/**
 * Composer — floating rounded-2xl card: chips above a full-width multiline
 * input (send shortcut from settings), a bottom toolbar with one control per
 * concern (＋ menu with attach and the Normal/Plan/Goal mode, permission
 * dropdown, agent profile picker, model+effort selector fed from the server
 * catalog), and a
 * round accent send button; busy state swaps in Abort.
 *
 * Batch B additions:
 *   - `/` opens a slash menu of REAL entries: skills from the session's
 *     `GET /skills` catalog, or on /new the workspace `GET /skills` catalog,
 *     plus client shortcuts that map to shipped actions. Unknown `/text`
 *     goes out as a plain prompt — nothing invented.
 *   - `@` opens a workspace file picker fed by `fs:search`; picks become
 *     reference chips that ride the prompt text as `@path` tokens.
 *   - Pasted images become preview chips and send as real base64 image
 *     content parts (the server format-gates and compresses them).
 *     Placeholder chips cover the async reads; sending blocks until they land.
 *   - Dropped files are a pure text gesture: each file's absolute path is
 *     inserted at the caret (quoted when it contains spaces) — no attachment
 *     chips, no upload. Desktop drops arrive through the host's native
 *     drag-drop bridge; a browser drop falls back to the bare file name.
 *   - A slash-looking draft that resolves to no entry is intercepted at send
 *     time with an inline confirm, so a typo never silently ships as prompt
 *     text (disabled `reference` skills explain themselves instead).
 */

import { memo, useCallback, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, useTransition, type DragEvent, type FocusEvent, type KeyboardEvent, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useFsSearchFeed, type FsSearchFeedSearch } from '../lib/fsSearchFeed';
import { fallbackOnEmbedForbidden, shouldRetryInEmbed, useEmbedMode } from '../embed/embedContext';
import { isPeerConnectionSource } from '../lib/peerAccess';
import { formatThinkingEffortWord } from '../lib/thinkingEffort';
import { useNavigate } from 'react-router-dom';

import type { AgentReferenceCandidate, AgentReferenceCandidatesQuery, DeferredAppendTiming, FsSearchHit, ModelBinding, PermissionMode, PromptPlanGate, PromptSkillActivation, SessionUsageError } from '@kiki/protocol';

import {
  buildSlashItems,
  classifySlashSubmission,
  completeSlashTrigger,
  extractSlashSkillTokens,
  hasInlineSlashCandidate,
  orderSlashItemsForDisplay,
  parseSlashDraft,
  parseSlashTrigger,
  removeSkillToken,
  type SlashActionId,
  type SlashItem,
} from '@kiki/session-core/commands';
import {
  ACCEPTED_IMAGE_MIMES,
  prepareThreadRefContext,
  agentRefDeletionRange,
  fileToImageAttachment,
  findAgentRefs,
  findConversationRefs,
  formatBytes,
  hasMention,
  insertDroppedPaths,
  insertThreadRef,
  isNativeExecutor,
  profileExecutor,
  removeAgentRef,
  removeThreadRef,
  revokeAttachmentPreviewUrl,
  replaceMentionTriggerWithAgentRef,
  subscribeComposerInserts,
  threadRefDeletionRange,
  parseMentionTrigger,
  pastedMediaType,
  pushInputHistory,
  readInputHistory,
  reserveImageFiles,
  reserveUploadFiles,
  type ComposerAttachment,
  type ConversationRefMatch,
  type SelectionAnnotation,
} from '@kiki/session-core/composer';
import { errorText, issueText, type I18nKey, type I18nParams } from '@kiki/session-core/i18n';
import {
  composerEnterAction,
  catalogModelSupportsEffort,
  modelThinkingEffortsForDisplay,
  normalizeSelectableModelAlias,
  projectedProfileModelState,
  projectedProfileModelRuleSource,
  resolveCatalogModel,
  resolveSelectedEffort,
  settingsServerSnapshot,
  settingsSnapshot,
  subscribeSettings,
  type ComposerModelSource,
} from '@kiki/session-core/settings';
import { useHost } from '../host';
import { isVscodeWebview, vscodeHost } from '../host/vscode';
import { useI18n } from '../i18n';
import {
  agentProfileCatalogQueryKey,
  agentProfileCatalogRefetchInterval,
  loadAgentProfileCatalog,
  type AgentProfileCatalogMode,
} from '../lib/agentProfileCatalog';
import { API_CODES, ApiError, type NamedAgentProfile } from '../lib/client';
import { isExecutorActionAvailable, mapExecutorCapabilities, resolveExecutorModelThinkingLevels } from '../lib/executorCapabilities';
import {
  filterAgentCandidates,
  groupAgentCandidates,
} from '../lib/agentMentionCandidates';
import { pendingModelSwitchChange, type PendingModelSwitch } from '@kiki/session-core/session/modelSwitchQueue';
import {
  anyOverlayOpen,
  COMPOSER_FLOATING_GROUP,
  FLOATING_PORTAL_OWNERS_ATTRIBUTE,
  notifyFloatingGroupOpen,
  registerOverlay,
  subscribeFloatingGroup,
} from '../lib/uiBusy';
import { useLayerHistory } from '../lib/layerHistory';
import { useSeatFileDrop } from './seatFileDrop';
import { isCoarsePointer, usePhoneMode } from '../lib/layoutHooks';
import { pushToast } from '../lib/toasts';
import { matchesShortcutAction } from '../lib/shortcuts';
import { useRemoteConnections } from '../lib/remoteConnections';
import { useDeferCatalogQueries, useDeferSecondaryBootQueries } from '../lib/bootHydrationGate';
import { useConnection } from '../state/connection';
import { useProfileFilePreview } from '../lib/profileFilePreview';
import { resolveProfileIcon } from '../lib/profileIcon';
import { FileGlyph, ImageTile, QuoteChip, SkillChip, TextTile } from './ContextChips';
import { ComposerFileTile } from './fileContextMenu';
import {
  useSubscribedAnnotations,
  type ConversationAnnotationStore,
} from './agent-workspace/useConversationAnnotations';
import { ContextMeter, type ContextMeterAutoCompact, type ContextMeterCompactAvailability, type ContextMeterUsage } from './ContextMeter';
import { LifeMark } from './LifeMark';
import { useComposerContextMenu } from './ComposerContextMenu';
import { ComposerInput, type ComposerReferenceLabel, type ComposerSkillSpan } from './ComposerInput';
import { normalizeComposerText, type ComposerInputHandle } from '../lib/composerInput';
import { Icon, resolvePluginSlotIconName } from './icons';
import { useExecutorCapabilityClock } from './harness/useExecutorCapabilityClock';
import { useComposerSsh } from './ssh/ComposerSsh';
import { roomRefFetcher, useRoomRefDirectory } from '../lib/roomRefs';
import { useThreadRefDirectory } from '../lib/threadRefs';
import { lazyComponent } from '../lib/lazyComponent';
import { engineLabel, useExecutorCatalog } from './settings/profileEditor/engines';
import type { ExecutionChoice, ExecutionContextGroup } from '@kiki/session-core/composer';
import { buildAliasModelOptions, buildCatalogModelOptions, modelFactBadges, modelTooltip, useProviderGroupLabel } from './modelSelectOptions';
import { POPOVER_SURFACE_CLASS } from './popoverSurfaceClass';
import type { SearchableSelectOption } from './SearchableSelect';
import { SessionRemainder } from './SessionRemainder';
import type { ContentContinuationHandle } from './transcriptDetail';
import { PersonaAvatar, type PersonaAvatarData } from './persona/PersonaAvatar';
import {
  AddMenu,
  type AddMenuExtensionItem,
  type AddMenuView,
  ComposerCardContext,
  ComposerPanelOrigin,
  PermissionSelect,
  POPOVER_LABEL_CLASS,
  RunModeChip,
  SendTimingRows,
  STATUS_SEGMENT_CLASS,
  STATUS_SEGMENT_ICON_CLASS,
  usePopover,
  type RunMode,
  type RunModeControls,
  type SendTimingChoice,
} from './ComposerControls';

import { usePluginPicker } from './capabilities/usePluginPicker';
import { useMcpPicker } from './capabilities/useMcpPicker';
import {
  interactiveInputRemainingMs,
  interpolatePluginPromptText,
  resolvePluginLocalizedText,
  selectComposerToolbarSlots,
  subscribePluginPromptInserts,
  type PluginPromptInsertRequest,
} from '@kiki/session-core';
import {
  useExecutePluginSlotAction,
  usePluginGuiSlots,
} from './plugins/PluginComposerSlots';
import type { LastResponseAtStore } from './composerWorking';

const ProfileSelect = lazyComponent(() => import('./harness/ProfileSelect').then((m) => m.ProfileSelect));
const ExecutionSelect = lazyComponent(() => import('./harness/ExecutionSelect').then((m) => m.ExecutionSelect));
const OutputLayerSelect = lazyComponent(() => import('./output-layer/OutputLayerSelect').then((m) => m.OutputLayerSelect));
const PluginStatusCapsules = lazyComponent(() => import('./plugins/PluginStatusCapsules').then((m) => m.PluginStatusCapsules));
const ComposerNotes = lazyComponent(() => import('./ComposerNotes').then((m) => m.ComposerNotes));
const CompactModelSheetDrawer = lazyComponent(() => import('./AddMenuImpl').then((m) => m.CompactModelSheetDrawer));
const AnchoredFloatingPopover = lazyComponent(() => import('./ComposerPopovers').then((m) => m.AnchoredFloatingPopover));
const ConfirmDialog = lazyComponent(() => import('./ConfirmDialog').then((m) => m.ConfirmDialog));
const SlashMenuBody = lazyComponent(() => import('./ComposerMenus').then((m) => m.SlashMenuBody));
const SkillPreviewCard = lazyComponent(() => import('./ComposerMenus').then((m) => m.SkillPreviewCard));
const MentionMenuBody = lazyComponent(() => import('./ComposerMenus').then((m) => m.MentionMenuBody));
const ExternalModelChoice = lazyComponent(() => import('./ComposerMenus').then((m) => m.ExternalModelChoice));
const ModelChip = lazyComponent(() => import('./ComposerMenus').then((m) => m.ModelChip));
const ComposerWorkingLine = lazyComponent(() => import('./ComposerMenus').then((m) => m.ComposerWorkingLine));

if (import.meta.env.MODE === 'test') {
  await Promise.all([
    ProfileSelect.preload(),
    ExecutionSelect.preload(),
    OutputLayerSelect.preload(),
    PluginStatusCapsules.preload(),
    ComposerNotes.preload(),
    CompactModelSheetDrawer.preload(),
    AnchoredFloatingPopover.preload(),
    ConfirmDialog.preload(),
    SlashMenuBody.preload(),
    SkillPreviewCard.preload(),
    MentionMenuBody.preload(),
    ExternalModelChoice.preload(),
    ModelChip.preload(),
    import('./ModelPicker').catch(() => undefined),
    ComposerWorkingLine.preload(),
  ]);
}

function shortRefId(id: string): string {
  const cleaned = id.replace(/^(?:session_|room_|thread_)/u, '');
  return cleaned.length > 14 ? `${cleaned.slice(0, 12)}…` : cleaned;
}

function stripModelProviderPrefix(modelId: string | undefined): string | undefined {
  if (modelId === undefined) return undefined;
  const slash = modelId.lastIndexOf('/');
  return slash >= 0 && slash < modelId.length - 1 ? modelId.slice(slash + 1) : modelId;
}

function fileExtensionTag(name: string, isDir: boolean, dirLabel: string): string {
  if (isDir) return dirLabel;
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return 'FILE';
  return name.slice(dot + 1).toUpperCase().slice(0, 6);
}

export interface PendingRuntimeControls {
  readonly model?: string;
  readonly profile?: string;
  readonly thinking?: string;
}

/** Localized descriptions for the client-side slash shortcuts (skills carry server text). */
/** `/btw` is listed only where a side question can be opened (not in a side agent's own composer). */
function withoutUnhandledActions(
  items: readonly SlashItem[],
  canAskSideQuestion: boolean,
  canOpenBranch: boolean,
  subagent: boolean,
): readonly SlashItem[] {
  return items.filter((item) => {
    if (item.action === 'btw') return canAskSideQuestion;
    if (item.action === 'branch') return canOpenBranch;
    if (subagent && item.action !== undefined && MAIN_ONLY_COMMANDS.has(item.action)) return false;
    return true;
  });
}

const MAIN_ONLY_COMMANDS = new Set(['undo', 'compact', 'fork', 'goal']);
const MENTION_DEBOUNCE_MS = 250;
const CATALOG_RETRY_INTERVAL_MS = 30_000;
/**
 * `/new` has no session id. Its in-flight create stays under this key and is
 * never copied onto the session id the route later adopts.
 */
const DRAFT_SEND_OWNER = '\0composer-draft';

function sendOwnerKey(sessionId: string | undefined): string {
  return sessionId === undefined ? DRAFT_SEND_OWNER : `s:${sessionId}`;
}

type SendFlight = {
  readonly owner: string;
  readonly generation: number;
};

const isTransientCatalogError = (error: unknown): boolean =>
  error instanceof ApiError && (error.code === API_CODES.TIMEOUT || error.code === -1);

const retryCatalog = (failureCount: number, error: Error): boolean =>
  isTransientCatalogError(error) && failureCount < 3;
const catalogRetryDelay = (attempt: number): number =>
  Math.min(1000 * 2 ** attempt, CATALOG_RETRY_INTERVAL_MS);
const catalogRefetchInterval = (query: { state: { error: Error | null } }): number | false =>
  isTransientCatalogError(query.state.error) ? CATALOG_RETRY_INTERVAL_MS : false;

let vscodeConversationSequence = 0;

function nextVscodeConversationKey(): string {
  vscodeConversationSequence += 1;
  return `vscode-conversation-${vscodeConversationSequence}`;
}

export { resolveSelectedEffort };

/** Fallback display/binding when the server echoes no profile on a session. */
export const DEFAULT_AGENT_PROFILE = 'agent';

const nonEmpty = (value: string | undefined): string | undefined =>
  value === undefined || value.trim() === '' ? undefined : value;

/**
 * The wire's private flag: a private profile hides from every public
 * enumeration surface (catalog list, this picker) but stays resolvable by
 * name. Read defensively so the exclusion activates the moment the catalog
 * serialization carries the field.
 */
const isPrivateProfile = (item: NamedAgentProfile): boolean =>
  (item as NamedAgentProfile & { readonly private?: boolean }).private === true;

/**
 * Whether one profile can answer as this session's main agent. Shared by the
 * execution panel (which nests each engine's own profiles) and the profile
 * list, so both offer exactly the same candidates.
 */
export const isConversationProfile = (item: NamedAgentProfile): boolean =>
  item.main === true && !item.disabled && !isPrivateProfile(item);

/**
 * Profile picker options: only enabled, non-private main profiles
 * (`main: true`) are conversation candidates. Sub-agent-only profiles are
 * never offered here — dispatch them with AgentRun instead. A previously
 * selected profile that has become unavailable remains visible on the
 * trigger with a diagnostic until the user reselects.
 *
 * Profiles are grouped by the engine that runs them, and the group header is
 * that engine's own name. A profile names the harness it drives, so listing
 * them under one undifferentiated heading made a Codex profile look like a
 * Kiki one; grouping by engine puts each one under the engine a reader already
 * recognises from the execution picker. Native profiles keep the product name
 * rather than the wire id, and the rows stay in the caller's order inside each
 * group so the picker's existing sort is preserved.
 */
export function buildAgentProfileOptions(
  items: readonly NamedAgentProfile[],
  t: (key: I18nKey, params?: I18nParams) => string,
  nativeLabel?: string,
): SearchableSelectOption[] {
  const pickable = items.filter(isConversationProfile);
  const toOption = (item: NamedAgentProfile, group: string): SearchableSelectOption => ({
    value: item.name,
    label: item.name === DEFAULT_AGENT_PROFILE ? t('composer.agentDefaultOption') : item.name,
    description: nonEmpty(item.description) ?? nonEmpty(item.when_to_use),
    hint: nonEmpty(item.pinned_model_alias),
    title: item.name,
    group,
    badges: [
      { label: item.source },
      ...(nonEmpty(item.thinking_effort) !== undefined
        ? [{ label: t('composer.profileEffortBadge', { effort: item.thinking_effort! }) }]
        : []),
    ],
  });
  const groupOf = (item: NamedAgentProfile): string => {
    const executor = profileExecutor(item);
    if (isNativeExecutor(executor)) {
      return nativeLabel !== undefined && nativeLabel !== '' ? nativeLabel : t('composer.profileGroupMain');
    }
    // A profile whose engine the catalog does not list still has to be
    // findable, so it is grouped under the raw id rather than dropped or
    // misfiled under Kiki.
    return executor;
  };
  return pickable.map((item) => toOption(item, groupOf(item)));
}

/** What the composer needs to know about an external engine driving main. */
export interface ComposerEngine {
  readonly label: string;
  readonly fork: boolean;
  readonly images: boolean;
  readonly permissionModes?: readonly string[];
  readonly modelThinkingLevels?: Readonly<Record<string, readonly string[]>>;
  readonly advertisesCompact?: boolean;
}

/** `/fork` leaves the slash menu when the engine's handshake refused forking. */
function withoutRefusedActions<T extends { readonly kind: string; readonly action?: string }>(items: T[], engine: ComposerEngine | undefined): T[] {
  return engine?.fork === false
    ? items.filter((item) => item.kind !== 'action' || (item.action !== 'fork' && item.action !== 'btw' && item.action !== 'branch'))
    : items;
}

type ComposerMenu =
  | { kind: 'slash'; start: number; end: number; query: string; inline: boolean }
  | { kind: 'mention'; start: number; query: string };

/** One undoable composer state: the text plus the caret that sat with it. */
interface ComposerUndoEntry {
  readonly text: string;
  readonly cursor: number;
}

/** anything-llm's PromptInput caps its local stack at 100; so does this one. */
const UNDO_STACK_LIMIT = 100;
const UNDO_COALESCE_PAUSE_MS = 500;

export interface ComposerUndoEditState {
  readonly kind: 'insert' | 'delete';
  readonly cursor: number;
  readonly at: number;
}

/**
 * Coalesce rapid single-character edits into word/pause-granularity undo
 * entries to avoid cloning multi-KB drafts on every keystroke, starting a fresh
 * snapshot on multi-char edits, pauses > 500ms, whitespace/newline boundaries,
 * insert↔delete flips, or cursor jumps.
 */
export function classifyUndoCoalescing(
  prevText: string,
  nextText: string,
  cursor: number,
  lastEdit: ComposerUndoEditState | null,
  now: number,
): { readonly coalesce: boolean; readonly nextEdit: ComposerUndoEditState | null } {
  const delta = nextText.length - prevText.length;
  if (delta === 1 && cursor >= 1 && cursor <= nextText.length) {
    const inserted = nextText[cursor - 1] ?? '';
    const nextEdit: ComposerUndoEditState = { kind: 'insert', cursor, at: now };
    if (
      lastEdit !== null
      && lastEdit.kind === 'insert'
      && cursor === lastEdit.cursor + 1
      && now - lastEdit.at <= UNDO_COALESCE_PAUSE_MS
    ) {
      if (inserted === '\n') return { coalesce: false, nextEdit };
      if (/\s/.test(inserted)) {
        const prevChar = cursor >= 2 ? (prevText[cursor - 2] ?? '') : '';
        return { coalesce: /\s/.test(prevChar), nextEdit };
      }
      return { coalesce: true, nextEdit };
    }
    return { coalesce: false, nextEdit };
  }
  if (delta === -1 && cursor >= 0 && cursor <= nextText.length) {
    const deleted = prevText[cursor] ?? '';
    const nextEdit: ComposerUndoEditState = { kind: 'delete', cursor, at: now };
    if (
      lastEdit !== null
      && lastEdit.kind === 'delete'
      && (cursor === lastEdit.cursor - 1 || cursor === lastEdit.cursor)
      && now - lastEdit.at <= UNDO_COALESCE_PAUSE_MS
      && deleted !== '\n'
    ) {
      return { coalesce: true, nextEdit };
    }
    return { coalesce: false, nextEdit };
  }
  return { coalesce: false, nextEdit: null };
}

const EMPTY_DRAFT_SKILLS: {
  readonly occurrences: readonly ReturnType<typeof extractSlashSkillTokens>['occurrences'][number][];
  readonly activations: readonly ReturnType<typeof extractSlashSkillTokens>['activations'][number][];
} = { occurrences: [], activations: [] };
const EMPTY_SKILL_SPANS: readonly ComposerSkillSpan[] = [];
const EMPTY_CONVERSATION_REFS: readonly ReturnType<typeof findConversationRefs>[number][] = [];
const EMPTY_AGENT_REFS: readonly ReturnType<typeof findAgentRefs>[number][] = [];
const EMPTY_BACKDROP_TOKENS: readonly {
  readonly start: number;
  readonly end: number;
  readonly raw: string;
  readonly kind: string;
  readonly profile: string | undefined;
}[] = [];
const EMPTY_OVERLAY_TOKENS: readonly ComposerReferenceLabel[] = [];
const EMPTY_STRING_IDS: readonly string[] = [];

function hasConversationRefCandidate(draft: string): boolean {
  return draft.includes('kiki://')
    || draft.includes('/s/')
    || draft.includes('/r/')
    || draft.includes('/rooms/')
    || draft.includes('://');
}

function hasLeadingOrInlineSlash(draft: string): boolean {
  return draft.includes('/') && /(?:^|\s)\//.test(draft);
}

function tokenSliceHasSpecialSyntax(slice: string): boolean {
  if (slice.includes('@') || slice.includes('[[')) return true;
  if (!slice.includes('/')) return false;
  return /(?:^|[\s([（「“"'])\//.test(slice)
    || slice.includes('://')
    || slice.includes('/s/')
    || slice.includes('/r/')
    || slice.includes('/rooms/');
}

function expandTokenNeighborhood(text: string, start: number, end: number, includePrecedingToken: boolean): string {
  let left = Math.max(0, Math.min(start, text.length));
  if (includePrecedingToken && left > 0) {
    while (left > 0 && /\s/.test(text[left - 1] ?? '')) left -= 1;
  }
  while (left > 0 && !/\s/.test(text[left - 1] ?? '')) left -= 1;
  let right = Math.max(left, Math.min(end, text.length));
  while (right < text.length && !/\s/.test(text[right] ?? '')) right += 1;
  return text.slice(left, right);
}

/**
 * True only when the active edit or cursor neighborhood creates, modifies,
 * completes, or deletes a slash command/skill, `@` mention, or conversation/agent
 * reference token (or when a trigger menu is already open). Plain prose edits in
 * a draft that already contains an earlier file path (`C:/...`, `/api/...`) or
 * `@ref` return false so typing stays on the zero-render coalesce path.
 */
export function isSpecialSyntaxEdit(
  prevText: string,
  nextText: string,
  cursor: number,
  menuOpen: boolean,
): boolean {
  if (menuOpen) return true;
  if (parseSlashTrigger(nextText, cursor) !== null || parseMentionTrigger(nextText, cursor) !== null) {
    return true;
  }
  const minLen = Math.min(prevText.length, nextText.length);
  let prefix = 0;
  while (prefix < minLen && prevText[prefix] === nextText[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix &&
    prevText[prevText.length - 1 - suffix] === nextText[nextText.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const prevEnd = prevText.length - suffix;
  const nextEnd = nextText.length - suffix;
  const inserted = nextText.slice(prefix, nextEnd);
  const deleted = prevText.slice(prefix, prevEnd);
  // Typing or deleting whitespace right after `/review` or `@agent` completes
  // or re-opens that token; check the immediately preceding token only when
  // the edit sits flush against a non-whitespace character (not after an
  // existing space separating an earlier path from new prose).
  const touchesBoundaryFromPrevToken =
    prefix > 0 &&
    !/\s/.test(prevText[prefix - 1] ?? '') &&
    ((inserted.length > 0 && /\s/.test(inserted[0] ?? '')) || (deleted.length > 0 && /\s/.test(deleted[0] ?? '')));
  const prevSlice = expandTokenNeighborhood(prevText, prefix, prevEnd, touchesBoundaryFromPrevToken);
  if (tokenSliceHasSpecialSyntax(prevSlice)) return true;
  const nextSlice = expandTokenNeighborhood(nextText, prefix, nextEnd, touchesBoundaryFromPrevToken);
  return tokenSliceHasSpecialSyntax(nextSlice);
}

/**
 * During the initial mobile cold-open window before the first transcript row
 * paints, mount a visually identical lightweight composer shell so SessionView
 * reaches `view_attach` immediately without paying for 20+ composer hooks and
 * catalog queries ahead of the conversation's own messages.
 */
export const Composer = memo(function Composer(props: Parameters<typeof ComposerFull>[0]) {
  const deferSecondaryBoot = useDeferSecondaryBootQueries();
  const { t } = useI18n();
  if (
    deferSecondaryBoot &&
    props.sessionId !== undefined &&
    props.needsYou === undefined &&
    (props.readDraftValue?.() ?? props.value) === '' &&
    props.queueEditing !== true &&
    props.messageEditing !== true
  ) {
    return (
      <div
        className="w-full"
        data-composer-variant={props.variant ?? 'main'}
        data-composer-boot-shell
      >
        {props.header}
        <div
          data-composer-card
          data-kiki-part="composer"
          data-run-mode="normal"
          className="composer-card relative rounded-[18px] bg-panel"
        >
          <div data-composer-body>
            <div className="px-3.5 pt-3 pb-1">
              <textarea
                rows={1}
                readOnly
                aria-label={t('composer.placeholder')}
                placeholder={props.disabledPlaceholder ?? t('composer.placeholder')}
                className="min-h-[28px] w-full resize-none bg-transparent text-[15px] leading-6 text-ink placeholder:text-ink-faint/70 focus:outline-none"
              />
            </div>
            <div data-composer-toolbar className="flex h-10 items-center justify-between gap-2 px-2.5 pb-1.5" />
          </div>
        </div>
      </div>
    );
  }
  return <ComposerFull {...props} />;
});

function ComposerFull({
  busy,
  disabled,
  variant = 'main',
  replyingTo,
  sendDisabled = false,
  sendDisabledTitle,
  disabledPlaceholder,
  value,
  valueRevision,
  readDraftValue,
  onChange,
  model,
  modelBinding,
  defaultModel,
  serverDefaultModel,
  modelSource,
  pendingModelSwitch,
  bindingSetting,
  pendingRuntimeControls,
  onCancelRuntimeControls,
  modelSwitchError,
  agentProfile,
  agentProfilePending = false,
  execution,
  boundExecution,
  onChangeExecution,
  executionPending = false,
  onCancelExecution,
  permissionMode,
  planMode,
  planGate,
  goalObjective = '',
  goalMode = false,
  efforts,
  effort,
  contextUsage,
  contextAutoCompact,
  sessionUsage,
  sessionUsageError,
  sessionEphemeral = false,
  busyPlaceholder,
  sessionId,
  agentId = 'main',
  delegationPosition,
  workspaceId,
  agentProfileCatalogMode,
  fsSearch,
  mentionScopeKey,
  attachments,
  quote,
  onRemoveQuote,
  quotes,
  onRemoveQuoteItem,
  annotations: annotationsProp,
  annotationStore,
  onRemoveAnnotation,
  onChangeAttachments,
  onActivateSkill,
  onSessionAction,
  onSideQuestion,
  onOpenBranch,
  onCompactContext,
  onChangeModel,
  personaPick,
  onRebuildContext,
  onChangePermissionMode,
  onChangePlanMode,
  onChangePlanGate,
  onChangeGoalObjective,
  onChangeGoalMode,
  onChangeEffort,
  onSend,
  onSendNow,
  busySendsNow = false,
  working,
  sessionRemainder,
  onAbort,
  abortPending = false,
  queueEditing = false,
  messageEditing = false,
  attachmentScopeKey,
  onQueueEditConfirm,
  onQueueEditCancel,
  header,
  onOpenImage,
  onQueueEditRemove,
  autoFocus,
  onUpdateAnnotation,
  onLocateAnnotation,
  needsYou,
  statusNotice,
  engine,
  sendTimingDefault,
  secondaryQueriesReady = true,
}: {
  busy: boolean;
  /**
   * Locks the textarea — busy/loading phases only (turn in flight, session
   * still loading, /new creation). Send-only gating belongs to sendDisabled.
   */
  disabled: boolean;
  /** Surface kind: main session, routed/embedded branch, or worker subagent. */
  variant?: 'main' | 'branch' | 'branch-embedded' | 'subagent';
  /** Subagent composer: the agent this message goes to ("Replying to …"). */
  replyingTo?: string;
  /**
   * Blocks sending without locking the textarea (default false): the /new
   * page uses it while no workspace or absolute path is chosen yet, so the
   * draft and the workspace pickers stay editable.
   */
  sendDisabled?: boolean;
  /** Tooltip explaining why sending is blocked while `sendDisabled`. */
  sendDisabledTitle?: string;
  /** Placeholder shown when the composer is disabled for a terminal endpoint. */
  disabledPlaceholder?: string;
  /** Controlled text (App owns per-session drafts). */
  value: string;
  /**
   * Optional monotonic revision bumped only on authoritative parent-driven
   * draft changes (clear after send, recovery, queue edit, session switch).
   * Allows parent workspaces to keep typing updates in refs without
   * re-rendering the enclosing view on every keystroke or coalesce flush.
   */
  valueRevision?: number;
  /** Live draft reader used on mount when the parent keeps typing out of React state. */
  readDraftValue?: () => string;
  onChange: (text: string) => void;
  model: string | undefined;
  /** Live model binding from session state (distinguishes virtual alias vs concrete pin). */
  modelBinding?: ModelBinding;
  /** The session's bound model, when set. */
  defaultModel: string | undefined;
  /** The server's configured default model (fresh sessions bind nothing). */
  serverDefaultModel: string | undefined;
  /** Where the effective model value comes from. */
  modelSource: ComposerModelSource;
  /**
   * A queued model switch: shown beside the model control so the pending
   * target is visible without pretending the actual model already changed.
   */
  pendingModelSwitch?: PendingModelSwitch;
  bindingSetting?: {
    readonly model: string;
    readonly thinking?: string | null;
    readonly state: 'applying' | 'next_step' | 'next_message' | 'failed';
    readonly error?: string;
    readonly busy?: boolean;
    readonly onRetry?: () => void;
    readonly onDismiss?: () => void;
  };
  /** Controls captured for the next real prompt, not a separate queue item. */
  pendingRuntimeControls?: PendingRuntimeControls;
  /** Clears the pending prompt controls without touching the live binding. */
  onCancelRuntimeControls?: () => void;
  /**
   * A failed read of the queued switch list. Known operations are kept, so this
   * is reported quietly with a retry instead of pretending the queue is empty.
   */
  modelSwitchError?: { readonly detail: string; readonly onRetry: () => void };
  /**
   * Main-agent profile shown in the picker (pending choice included). Omit
   * together with `onChangeAgentProfile` to hide the control entirely.
   */
  agentProfile?: string;
  /** A confirmed switch is waiting for the next prompt — accent tint. */
  agentProfilePending?: boolean;
  /**
   * Which engine runs this session, and which of that engine's profiles when
   * one is selected. Provided together with `onChangeExecution`; the pair
   * replaces the profile-only chip, because the engine and its profile are one
   * choice. The pick shown is the pending one when a switch is waiting.
   */
  execution?: ExecutionChoice;
  /** What this session was bound to before any pending choice. */
  boundExecution?: ExecutionChoice;
  onChangeExecution?: (next: ExecutionChoice) => void;
  /** A confirmed engine switch applies from the next message — accent tint. */
  executionPending?: boolean;
  /**
   * Drops a switch that is still waiting for the next message. Supplied only
   * while one is pending, which is the only time the chip offers it.
   */
  onCancelExecution?: () => void;
  /**
   * What the bound execution grants the engine (Kiki tool groups, delegation),
   * read from the server's resolved binding. Stated as facts under the panel,
   * never written back as an override.
   */
  executionGrants?: {
    readonly kikiContext: readonly ExecutionContextGroup[] | undefined;
    readonly allowKikiSubagents: boolean | undefined;
  };
  permissionMode: PermissionMode;
  /** PromptSubmission.plan_mode — the wire field name (verified). */
  planMode: boolean;
  /**
   * Effective plan gate for the next prompt (`plan_gate`). Provided together
   * with `onChangePlanGate` only where a session-level override exists (/s);
   * the Mode menu's gate row hides when the pair is absent (/new).
   */
  planGate?: PromptPlanGate;
  goalObjective?: string;
  /**
   * Goal mode (composer toggle): the next plain message is sent with
   * `goal_objective` set to its text. Rendered as a toolbar toggle plus an
   * armed chip above the input; only when `onChangeGoalMode` is wired.
   */
  goalMode?: boolean;
  /** support_efforts of the effective model; effort UI hides when absent. */
  efforts: readonly string[] | undefined;
  effort: string | undefined;
  /** Session context usage for the footer's mini meter (hidden when absent). */
  contextUsage?: { readonly used?: number; readonly limit: number };
  /** Automatic-compaction point wiring for the meter's detail card. */
  contextAutoCompact?: ContextMeterAutoCompact;
  /**
   * Lifetime cumulative usage for the context meter's detail card (hidden when
   * absent). Main sessions pass the session record's `SessionUsage`; the
   * subagent variant passes that agent's projected totals (no cost pricing).
   */
  sessionUsage?: ContextMeterUsage;
  /** Why the session's cumulative usage is missing or short (wire `usage_error`). */
  sessionUsageError?: SessionUsageError;
  /** Temporary sessions skip persistent accounting polls in the context meter card (U1). */
  sessionEphemeral?: boolean;
  /** Placeholder while busy (queue steering on /s, creation progress on /new). */
  busyPlaceholder?: string;
  /** Session scope for the skills catalog + session-scoped shortcuts. */
  sessionId?: string;
  /** Agent whose frozen model domain applies; defaults to the main agent. */
  agentId?: string;
  /** Effective delegation position (`main` for main & branches, `sub` for subagents). */
  delegationPosition?: 'main' | 'sub';
  /** Registered workspace id for the /new draft's skill catalog. */
  workspaceId?: string;
  /** Named agent profile catalog visibility and workspace scope. */
  agentProfileCatalogMode: AgentProfileCatalogMode;
  /**
   * File-picker feed for `@` mentions (session `fs:search` on /s, workspace
   * `fs:search` on /new). Omit to disable the picker.
   */
  fsSearch?: FsSearchFeedSearch;
  /** Cache scope for picker results (workspace id on /new); defaults to sessionId. */
  mentionScopeKey?: string;
  /** Controlled attachment chips (parent owns them beside the draft). */
  attachments: readonly ComposerAttachment[];
  /** Selected transcript text quoted into this prompt; rendered as a chip. */
  quote?: string | null;
  onRemoveQuote?: () => void;
  quotes?: readonly import('@kiki/session-core/composer').SelectionQuote[];
  onRemoveQuoteItem?: (id: string) => void;
  /** Selection annotations (quote + comment) accumulating beside the quote. */
  annotations?: readonly SelectionAnnotation[];
  /** Scoped draft annotation store — avoids re-rendering host workspace views on note edits. */
  annotationStore?: ConversationAnnotationStore;
  onRemoveAnnotation?: (id: string) => void;
  /**
   * Setter accepting a next array or an updater over the previous one. The
   * updater form is what back-to-back image pastes use — render closures go
   * stale while file reads are in flight.
   */
  onChangeAttachments: (
    next:
      | readonly ComposerAttachment[]
      | ((previous: readonly ComposerAttachment[]) => readonly ComposerAttachment[]),
  ) => void;
  /** Skill activation — the wire path for slash commands (POST :activate). */
  onActivateSkill?: (name: string, args: string, attachments: readonly ComposerAttachment[], userInput: string) => void | Promise<unknown>;
  /** Session-scoped shortcuts (/fork, /undo, /compact). */
  onSessionAction?: (action: 'fork' | 'undo' | 'compact') => void;
  /** `/btw [question]`: open a side question beside the session; the text, when given, is sent to it. */
  onSideQuestion?: (question?: string) => void;
  /** `/branch [task]`: open an in-session branch with an optional task. */
  onOpenBranch?: (task?: string) => void;
  /** The context meter's click target (asks the session to compact). */
  onCompactContext?: () => void;
  /** Model picked in the panel; a bound agent rebinds on the server, so the
   * callback may be async and may fail (the panel reports that failure). */
  onChangeModel: (model: string | undefined) => void | boolean | 'deferred' | Promise<void | boolean | 'deferred'>;
  /** Profile picked in the select; the parent owns the confirm/pending flow. */
  onChangeAgentProfile?: (name: string) => void;
  /**
   * Agent chip persona controls (`/new` draft and live main sessions). A picked
   * persona replaces the chip's label with its face and name on a paper chip;
   * picking a profile (or clearing the persona) switches back. Omit for views
   * that do not allow persona switching (subagents, room seats).
   */
  personaPick?: {
    readonly value: PersonaAvatarData | undefined;
    readonly onChange: (id: string | undefined) => void;
    /**
     * Optional atomic handler when the user picks a profile or execution while
     * a persona is active. Live sessions use this to send a single atomic
     * `{ persona: null, profile }` request instead of firing `onChange(undefined)`
     * followed by `onChangeExecution(next)`.
     */
    readonly onSelectExecution?: (next: ExecutionChoice) => void;
    /**
     * Whether the trigger chip shows an inline `×` clear button next to the
     * persona name. Defaults to `true` for `/new` drafts; live sessions set
     * `false` so established threads switch via the dropdown menu without a
     * permanent close button cluttering the toolbar.
     */
    readonly allowInlineClear?: boolean;
  };
  onRebuildContext?: () => Promise<{ readonly changed: boolean; readonly queued?: boolean }>;
  onChangePermissionMode: (mode: PermissionMode) => void;
  onChangePlanMode: (on: boolean) => void;
  /** Session plan-gate pick; required for the Mode menu's gate row to show. */
  onChangePlanGate?: (gate: PromptPlanGate) => void;
  onChangeGoalObjective?: (objective: string) => void;
  /** Goal-mode toggle; when absent the composer hides the goal toggle button. */
  onChangeGoalMode?: (on: boolean) => void;
  onChangeEffort: (effort: string | undefined) => void;
  /**
   * Fire the prompt. Returning the submission's promise lets the composer
   * hold its send latch until the round settles (accepted or failed), so a
   * second click/Enter during the in-flight gap cannot double-send; a
   * rejection restores the button for retry. `options.goalObjective` rides
   * the submission as `goal_objective` (a `/goal …` prefix or an armed goal
   * mode), creating the session goal with the message. `options.appendTiming`
   * is the send-timing menu's one-shot pick: it overrides the session's
   * configured queue timing for this prompt only. `options.presentation`
   * annotates spans in the raw text sent with this prompt.
   */
  onSend: (
    text: string,
    attachments: readonly ComposerAttachment[],
    options?: {
      readonly goalObjective?: string;
      readonly goalReplace?: boolean;
      readonly appendTiming?: DeferredAppendTiming;
      readonly presentation?: import('@kiki/transcript').TextPresentation;
      readonly skills?: readonly PromptSkillActivation[];
    },
  ) => void | Promise<unknown>;
  /**
   * Send into the running turn instead of queueing behind it (⌘/Ctrl+Enter
   * under the default Enter semantics). Omit where there is no running turn
   * to join; the key then falls back to a normal send. `presentation` carries
   * spans in the raw text sent with this prompt.
   */
  onSendNow?: (
    text: string,
    attachments: readonly ComposerAttachment[],
    presentation?: import('@kiki/transcript').TextPresentation,
    skills?: readonly PromptSkillActivation[],
  ) => void | Promise<unknown>;
  /**
   * The session's configured default queue timing. When set and not editing an
   * existing message or queue entry, the send button renders a split caret
   * menu for one-shot timing picks (immediate/default, send now when busy, or
   * deferred after subagents/tasks) without changing the session default.
   * Omit to drop the menu.
   */
  sendTimingDefault?: DeferredAppendTiming;
  /**
   * While busy, the plain send joins the running turn too (a conversation
   * with no queue surface of its own): the button reads as "send into this
   * turn" rather than "queue", and the separate send-now hint is dropped.
   */
  busySendsNow?: boolean;
  /**
   * The agent is working on this conversation: the row under the card shows
   * a quiet working line with the age of its latest output. Omit when idle
   * or while the session waits on the user (the tray says that instead).
   * `queued` holds details if a model request is waiting on governance admission.
   */
  working?: {
    readonly startedAt?: number | undefined;
    readonly lastResponseAt?: number | undefined;
    readonly lastResponseAtStore?: LastResponseAtStore | undefined;
    readonly queued?: {
      readonly waitedMs: number;
      readonly modelId?: string;
      readonly blockingRules?: readonly string[];
    };
  };
  /**
   * Session structures this window did not carry — the snapshot fields the
   * header shows and the agent roster. Rendered as one quiet entry at the right
   * end of the footer row, on the same line as the working sentence, so a reader
   * at the input can see what is missing without scrolling back through the
   * transcript. Omitted when nothing is missing.
   *
   * Read from the same controller state as the reading column's own outlet, so
   * both offer the same refs and the same recovery.
   */
  sessionRemainder?: ContentContinuationHandle | undefined;
  /** Omit when there is nothing to abort (e.g. /new session creation). */
  onAbort?: () => void;
  /**
   * A stop request is in flight: the stop button disables itself so clicks
   * during the round trip cannot fan out duplicate cancels, and it clears
   * once the request settles (success or failure).
   */
  abortPending?: boolean;
  /**
   * Queue-edit mode (a queued message's text is parked in the draft): the send
   * button becomes a confirm check that routes to onQueueEditConfirm — the
   * edit lands back at the message's ORIGINAL queue position — and the stop
   * button becomes a two-step remove for that queued message. Slash-command
   * classification is skipped: the draft is verbatim message text here.
   */
  queueEditing?: boolean;
  /** Inline history edit: submit verbatim content to the existing edit-resend action. */
  messageEditing?: boolean;
  /** Draft/edit identity for delayed clipboard and native picker results. */
  attachmentScopeKey?: string;
  onQueueEditConfirm?: (text: string, attachments: readonly ComposerAttachment[], presentation?: import('@kiki/transcript').TextPresentation) => void | Promise<unknown>;
  onQueueEditCancel?: () => void;
  onQueueEditRemove?: () => void;
  /**
   * The goal + queue stack (see ComposerHeader): sheets tucked behind the
   * card's top edge, rendered right above the card.
   */
  header?: ReactNode;
  /** Open an attached image in the lightbox (tray thumbnails are buttons when set). */
  onOpenImage?: (src: string, name: string) => void;
  /** Marks the textarea as the dialog's initial-focus target (`data-autofocus`). */
  autoFocus?: boolean;
  /** Edit an unsent note's comment from the notes pill's panel. */
  onUpdateAnnotation?: (id: string, comment: string) => void;
  /** Scroll the timeline to the passage an unsent note quotes. */
  onLocateAnnotation?: (annotation: SelectionAnnotation) => void;
  /**
   * What is waiting on the user (approvals, questions). With an empty,
   * unfocused draft the card body becomes `render(footer)` — the decision
   * itself; with a draft in progress a bar above the card offers it instead,
   * and the card takes over only when the bar is clicked. Leaving the
   * takeover restores the draft and its caret.
   */
  needsYou?: {
    readonly count: number;
    readonly render: (footer: ReactNode) => ReactNode;
    /** Bumped by an explicit Review elsewhere: take the card over now. */
    readonly takeOverSeq?: number;
  };
  /**
   * One quiet connection fact for the line under the card (reconnecting,
   * disconnected). The line keeps the working state beside it.
   */
  statusNotice?: ReactNode;
  /**
   * The external engine the main agent runs on. Its model ids are the
   * engine's own, not Kiki catalog entries, so they are shown as set and never
   * flagged unavailable; entries the handshake refused (fork, images) leave
   * the composer.
   */
  engine?: ComposerEngine;
  /**
   * Secondary per-session capability/picker queries (frozen menu, skills, plugin
   * slots, SSH, plugin/MCP usage) wait until the conversation's first timeline
   * frame is ready so session switches do not saturate HTTP/1.1 connections.
   */
  secondaryQueriesReady?: boolean;
}) {
  const annotations = useSubscribedAnnotations(annotationStore, annotationsProp);
  const quoteItems = quotes ?? (quote === undefined || quote === null ? [] : [{ id: 'legacy-quote', quote }]);
  const host = useHost();
  const vscodeRuntime = isVscodeWebview();
  const vscodeConversationRef = useRef<
    { key: string; sessionId: string | undefined } | undefined
  >(undefined);
  if (vscodeRuntime) {
    const conversation = vscodeConversationRef.current;
    if (conversation === undefined) {
      vscodeConversationRef.current = {
        key: sessionId ?? nextVscodeConversationKey(),
        sessionId,
      };
    } else if (conversation.sessionId === undefined && sessionId !== undefined) {
      conversation.sessionId = sessionId;
    } else if (conversation.sessionId !== sessionId) {
      vscodeConversationRef.current = {
        key: sessionId ?? nextVscodeConversationKey(),
        sessionId,
      };
    }
  }
  const vscodeConversationId = vscodeConversationRef.current?.key;
  const { client, connectionId, connectionSource, scopeId, localClient, meta } = useConnection();
  // In a remote space the message is delivered on another machine's home, so
  // the line above the card names that home. Nothing to say in a local space.
  const remoteControlClient = localClient ?? (isPeerConnectionSource(connectionSource) || connectionSource === 'ssh' ? null : client);
  // Only a remote space reads the list, so a local one keeps no 8-second
  // observer on it.
  const remoteRecords = useRemoteConnections(connectionId === null ? null : remoteControlClient);
  const remoteTarget = connectionId === null
    ? null
    : remoteRecords.data?.find((record) => record.id === connectionId) ?? null;
  const remoteTargetLabel = remoteTarget?.label.trim() ?? '';
  const { t, tp, locale } = useI18n();
  const navigate = useNavigate();
  const sendShortcut = useSyncExternalStore(
    subscribeSettings,
    settingsSnapshot,
    settingsServerSnapshot,
  ).sendShortcut;
  // Phone contract: the IME's Enter is the newline key (sending belongs to
  // the button), and the input text stays ≥16px so iOS never zooms on focus.
  const phoneMode = usePhoneMode();
  // Mirror the controlled `value` locally and coalesce plain prose typing and
  // Chinese IME composition/commits behind a short trailing timer +
  // `startDraftTransition` so CodeMirror paints every keystroke with zero
  // intermediate Composer/SessionView renders. Active slash/mention/link edits
  // and external resets still sync immediately; `liveTextRef` always holds the
  // latest keystroke and is passed to `ComposerInput` so a deferred commit can
  // never clobber newer characters or active IME preedit DOM.
  const normalizedPropValue = normalizeComposerText(value);
  const initialDraftValue = normalizeComposerText(readDraftValue !== undefined ? readDraftValue() : value);
  // Strictly storage-owner-scoped (`sessionId:connectionId:scopeId:agentId`):
  // never include `queueEditing`, `messageEditing`, or `attachmentScopeKey`,
  // because `SessionView` already saves and restores parked drafts across
  // queue/message edits via `updateDraft` + `valueRevision`.
  const draftOwnerKey = `${sessionId ?? ''}:${connectionId ?? ''}:${scopeId}:${agentId}`;
  const [, startDraftTransition] = useTransition();
  const [localText, setLocalText] = useState(initialDraftValue);
  const localTextRef = useRef(localText);
  const liveTextRef = useRef(initialDraftValue);
  const lastCommittedRef = useRef(initialDraftValue);
  const lastEmittedRef = useRef(initialDraftValue);
  const externalValueRef = useRef(initialDraftValue);
  const externalRevisionRef = useRef(0);
  const externalResetDuringCompositionRef = useRef(false);
  const pendingEmitsRef = useRef<string[]>([]);
  const prevDraftOwnerRef = useRef(draftOwnerKey);
  const prevPropValueRef = useRef(normalizedPropValue);
  const prevValueRevisionRef = useRef(valueRevision);
  const onChangeRef = useRef(onChange);
  const composingRef = useRef(false);
  const compositionStartTextRef = useRef(initialDraftValue);
  const undoStackRef = useRef<ComposerUndoEntry[]>([]);
  const redoStackRef = useRef<ComposerUndoEntry[]>([]);
  const lastUndoEditRef = useRef<ComposerUndoEditState | null>(null);
  const lastCursorRef = useRef(0);
  const textareaRef = useRef<ComposerInputHandle>(null);
  const menuRef = useRef<ComposerMenu | null>(null);
  const draftSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelDraftSyncTimer = useCallback(() => {
    if (draftSyncTimerRef.current !== null) {
      clearTimeout(draftSyncTimerRef.current);
      draftSyncTimerRef.current = null;
    }
  }, []);
  const readAuthoritativeLiveText = useCallback(
    () => normalizeComposerText(textareaRef.current?.value ?? liveTextRef.current),
    [],
  );
  const draftOwnerChanged = prevDraftOwnerRef.current !== draftOwnerKey;
  const nextOwnerDraft = draftOwnerChanged
    ? normalizeComposerText(readDraftValue !== undefined ? readDraftValue() : value)
    : null;
  const shouldCheckExternalReset =
    !draftOwnerChanged &&
    (valueRevision !== undefined
      ? prevValueRevisionRef.current !== valueRevision
      : prevPropValueRef.current !== normalizedPropValue);
  const echoIndex =
    shouldCheckExternalReset && valueRevision === undefined
      ? pendingEmitsRef.current.indexOf(normalizedPropValue)
      : -1;
  const isAuthoritativeReset = shouldCheckExternalReset && echoIndex < 0;
  const renderExternalValue = draftOwnerChanged
    ? nextOwnerDraft!
    : isAuthoritativeReset
      ? normalizedPropValue
      : externalValueRef.current;
  const renderExternalRevision = externalRevisionRef.current + (draftOwnerChanged || isAuthoritativeReset ? 1 : 0);
  const text = draftOwnerChanged
    ? nextOwnerDraft!
    : isAuthoritativeReset
      ? normalizedPropValue
      : localText;
  const emitChange = useCallback((next: string) => {
    lastEmittedRef.current = next;
    if (valueRevision === undefined) {
      const lastExpected = pendingEmitsRef.current.length > 0
        ? pendingEmitsRef.current.at(-1)
        : prevPropValueRef.current;
      if (next !== lastExpected) {
        pendingEmitsRef.current.push(next);
        if (pendingEmitsRef.current.length > 64) {
          pendingEmitsRef.current.splice(0, pendingEmitsRef.current.length - 64);
        }
      }
    }
    onChangeRef.current(next);
  }, [valueRevision]);
  const clearDraftLocally = useCallback(() => {
    cancelDraftSyncTimer();
    pendingEmitsRef.current.length = 0;
    liveTextRef.current = '';
    lastCommittedRef.current = '';
    externalValueRef.current = '';
    externalRevisionRef.current += 1;
    if (localTextRef.current !== '') setLocalText('');
    if (!composingRef.current) {
      textareaRef.current?.setValueAndCursor('', 0);
    }
    emitChange('');
  }, [cancelDraftSyncTimer, emitChange]);
  const cancelQueueOrMessageEdit = useCallback(() => {
    cancelDraftSyncTimer();
    pendingEmitsRef.current.length = 0;
    lastEmittedRef.current = lastCommittedRef.current;
    onQueueEditCancel?.();
  }, [cancelDraftSyncTimer, onQueueEditCancel]);
  const flushDraftSync = useCallback(() => {
    cancelDraftSyncTimer();
    const latest = liveTextRef.current;
    lastCommittedRef.current = latest;
    startDraftTransition(() => {
      setLocalText(latest);
      if (latest !== lastEmittedRef.current) {
        emitChange(latest);
      }
    });
  }, [cancelDraftSyncTimer, emitChange, startDraftTransition]);
  useLayoutEffect(() => {
    if (prevDraftOwnerRef.current !== draftOwnerKey) {
      cancelDraftSyncTimer();
      if (lastCommittedRef.current !== lastEmittedRef.current) {
        const committed = lastCommittedRef.current;
        lastEmittedRef.current = committed;
        onChangeRef.current(committed);
      }
      prevDraftOwnerRef.current = draftOwnerKey;
      prevPropValueRef.current = normalizedPropValue;
      prevValueRevisionRef.current = valueRevision;
      pendingEmitsRef.current.length = 0;
      undoStackRef.current = [];
      redoStackRef.current = [];
      lastUndoEditRef.current = null;
      lastCursorRef.current = 0;
      composingRef.current = false;
      externalResetDuringCompositionRef.current = false;
      const committedOwnerDraft = nextOwnerDraft ?? normalizeComposerText(readDraftValue !== undefined ? readDraftValue() : value);
      liveTextRef.current = committedOwnerDraft;
      lastCommittedRef.current = committedOwnerDraft;
      lastEmittedRef.current = committedOwnerDraft;
      compositionStartTextRef.current = committedOwnerDraft;
      externalValueRef.current = committedOwnerDraft;
      externalRevisionRef.current = renderExternalRevision;
      localTextRef.current = committedOwnerDraft;
      onChangeRef.current = onChange;
      if (localText !== committedOwnerDraft) setLocalText(committedOwnerDraft);
      return;
    }
    onChangeRef.current = onChange;
    if (
      valueRevision !== undefined
        ? prevValueRevisionRef.current !== valueRevision
        : prevPropValueRef.current !== normalizedPropValue
    ) {
      prevPropValueRef.current = normalizedPropValue;
      prevValueRevisionRef.current = valueRevision;
      const committedEchoIndex = valueRevision !== undefined ? -1 : pendingEmitsRef.current.indexOf(normalizedPropValue);
      if (committedEchoIndex >= 0) {
        pendingEmitsRef.current.splice(0, committedEchoIndex + 1);
        localTextRef.current = localText;
      } else {
        cancelDraftSyncTimer();
        pendingEmitsRef.current.length = 0;
        liveTextRef.current = normalizedPropValue;
        lastCommittedRef.current = normalizedPropValue;
        lastEmittedRef.current = normalizedPropValue;
        externalValueRef.current = normalizedPropValue;
        externalRevisionRef.current = renderExternalRevision;
        localTextRef.current = normalizedPropValue;
        if (composingRef.current) {
          externalResetDuringCompositionRef.current = true;
        }
        if (localText !== normalizedPropValue) setLocalText(normalizedPropValue);
      }
    } else {
      prevPropValueRef.current = normalizedPropValue;
      localTextRef.current = localText;
    }
  });
  useLayoutEffect(() => () => {
    cancelDraftSyncTimer();
    if (lastCommittedRef.current !== lastEmittedRef.current) {
      const committed = lastCommittedRef.current;
      lastEmittedRef.current = committed;
      onChangeRef.current(committed);
    }
  }, [cancelDraftSyncTimer]);
  const commitText = useCallback((
    nextText: string,
    options?: {
      readonly urgent?: boolean;
      readonly cursor?: number;
      readonly prevForSyntax?: string;
      readonly fromComposition?: boolean;
    },
  ) => {
    if (composingRef.current) {
      cancelDraftSyncTimer();
      return;
    }
    const normalized = normalizeComposerText(nextText);
    const prevLive = liveTextRef.current;
    liveTextRef.current = normalized;
    lastCommittedRef.current = normalized;
    const urgent = options?.urgent === true;
    const fromComposition = options?.fromComposition === true;
    const prevForSyntax = options?.prevForSyntax ?? prevLive;
    const cursor = options?.cursor ?? normalized.length;
    const syntaxEdge = isSpecialSyntaxEdit(prevForSyntax, normalized, cursor, menuRef.current !== null);
    const emptyEdgeChanged = (localTextRef.current.trim() === '') !== (normalized.trim() === '');
    if (urgent || syntaxEdge || (fromComposition && emptyEdgeChanged)) {
      cancelDraftSyncTimer();
      setLocalText(normalized);
      startDraftTransition(() => {
        emitChange(liveTextRef.current);
      });
      return;
    }
    // Plain-prose typing / Chinese IME commits / clearing during active input:
    // coalesce React state + parent sync behind a 120ms trailing timer so
    // CodeMirror paints every keystroke with zero intermediate Composer renders.
    const deltaLen = Math.abs(normalized.length - prevLive.length);
    const isInteractiveBurstEdit =
      fromComposition ||
      (interactiveInputRemainingMs() > 0 && (deltaLen === 1 || normalized === '')) ||
      (deltaLen === 1 && prevLive.trim() !== '' && normalized.trim() !== '');
    if (isInteractiveBurstEdit) {
      if (valueRevision !== undefined) {
        emitChange(normalized);
      }
      cancelDraftSyncTimer();
      draftSyncTimerRef.current = setTimeout(flushDraftSync, 120);
      return;
    }
    cancelDraftSyncTimer();
    startDraftTransition(() => {
      const latest = liveTextRef.current;
      setLocalText(latest);
      emitChange(latest);
    });
  }, [cancelDraftSyncTimer, emitChange, flushDraftSync, startDraftTransition, valueRevision]);
  // Custom right-click menu for the input (cut / copy / paste / select all).
  // Keyboard and menu paste share the native file-copy / browser media policy.
  type ClipboardContent = { text: string; files: File[] };
  const pasteContentRef = useRef<(read: () => Promise<ClipboardContent>) => Promise<void>>(async () => {});
  const attachmentOwner = `${sessionId ?? ''}:${connectionId ?? ''}:${scopeId}:${attachmentScopeKey ?? ''}:${queueEditing}:${messageEditing}`;
  const attachmentOwnerRef = useRef({ key: attachmentOwner });
  if (attachmentOwnerRef.current.key !== attachmentOwner) attachmentOwnerRef.current = { key: attachmentOwner };
  const owner = attachmentOwnerRef.current;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const ownsAttachmentResult = () => mountedRef.current && attachmentOwnerRef.current === owner;
  // The inline message editor opens ready to type: it takes the caret once per
  // edit owner when first editable, with preventScroll so a failed submit
  // toggling `disabled` never steals focus or scrolls the timeline (E21).
  const autoFocusedEditOwnerRef = useRef<string | null>(null);
  useEffect(() => {
    if (!messageEditing) {
      autoFocusedEditOwnerRef.current = null;
      return;
    }
    if (!autoFocus || disabled) return;
    if (autoFocusedEditOwnerRef.current === attachmentOwner) return;
    autoFocusedEditOwnerRef.current = attachmentOwner;
    textareaRef.current?.focus({ preventScroll: true });
  }, [messageEditing, autoFocus, disabled, attachmentOwner]);
  const pasteDraftRef = useRef({ sessionId, connectionId, scopeId });
  pasteDraftRef.current = { sessionId, connectionId, scopeId };
  const ownsReservedAttachmentResult = () => mountedRef.current &&
    (queueEditing || messageEditing ? ownsAttachmentResult() :
      pasteDraftRef.current.sessionId === sessionId && pasteDraftRef.current.connectionId === connectionId && pasteDraftRef.current.scopeId === scopeId);
  const { onContextMenu: onComposerContextMenu, menu: composerContextMenu } =
    useComposerContextMenu({ textareaRef, onChange, onPasteContent: (read) => pasteContentRef.current(read) });
  // Event handlers can run several times before a controlled prop rerender.
  // Keep a synchronous attachment baseline alongside the rendered value so
  // same-tick paste/drop batches reserve against one another.
  const attachmentBaselineRef = useRef(attachments);
  attachmentBaselineRef.current = attachments;
  const attachmentKeyMapRef = useRef(new WeakMap<ComposerAttachment, number>());
  const nextAttachmentKeyRef = useRef(1);
  const attachmentKeyOf = (attachment: ComposerAttachment): string => {
    const map = attachmentKeyMapRef.current;
    let id = map.get(attachment);
    if (id === undefined) {
      id = nextAttachmentKeyRef.current;
      nextAttachmentKeyRef.current += 1;
      map.set(attachment, id);
    }
    return `${attachment.kind}-${id}`;
  };
  const updateAttachments = (
    next:
      | readonly ComposerAttachment[]
      | ((previous: readonly ComposerAttachment[]) => readonly ComposerAttachment[]),
  ) => {
    if (typeof next === 'function') {
      onChangeAttachments((current) => {
        const updated = next(current);
        if (ownsAttachmentResult()) attachmentBaselineRef.current = updated;
        return updated;
      });
      return;
    }
    attachmentBaselineRef.current = next;
    onChangeAttachments(next);
  };
  // The permission chip owns the approval mode; the ＋ menu owns attach,
  // the run-shape (Mode) view and rebuild. `/plan` and `/goal` open ＋ straight
  // into its Mode view. The /new draft has no parent goal flag, so it arms
  // goal locally (`localGoalArmed`).
  const [modeOpen, setModeOpen] = useState(false);
  const [addView, setAddView] = useState<AddMenuView>('closed');
  // The invalid-model diagnostic opens the model chip's own menu through this
  // counter (the chip keeps owning the menu and its catalog).
  const [modelMenuSignal, setModelMenuSignal] = useState(0);
  const isMain = variant === 'main';
  const isBranch = variant === 'branch' || variant === 'branch-embedded';
  const centerChrome = isMain || variant === 'branch';
  const branchWritable = isBranch && !disabled && !messageEditing && !queueEditing;
  const deferSecondaryBoot = useDeferCatalogQueries();
  const secondaryReady = !deferSecondaryBoot && secondaryQueriesReady;
  const ssh = useComposerSsh(sessionId, centerChrome && !vscodeRuntime && secondaryReady);
  const [localGoalArmed, setLocalGoalArmed] = useState(false);
  // Run shape: Normal / Plan / Goal are one exclusive choice. A live session
  // owns goal mode (onChangeGoalMode); the /new draft arms it locally and
  // folds it into the send as the objective.
  const goalArmed = onChangeGoalMode !== undefined
    ? goalMode
    : localGoalArmed || goalObjective !== '';
  const runMode: RunMode = goalArmed ? 'goal' : planMode ? 'plan' : 'normal';
  const setGoalArmed = (on: boolean) => {
    if (onChangeGoalMode !== undefined) {
      onChangeGoalMode(on);
      return;
    }
    setLocalGoalArmed(on);
    if (!on && goalObjective !== '') onChangeGoalObjective?.('');
  };
  const changeRunMode = (next: RunMode) => {
    if (next !== 'plan' && planMode) onChangePlanMode(false);
    if (next === 'plan' && !planMode) onChangePlanMode(true);
    if ((next === 'goal') !== goalArmed) setGoalArmed(next === 'goal');
  };
  const [menu, setMenu] = useState<ComposerMenu | null>(null);
  menuRef.current = menu;
  const editorContainerRef = useRef<HTMLDivElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const photosInputRef = useRef<HTMLInputElement | null>(null);
  useLayoutEffect(() => {
    const editorEl = editorContainerRef.current;
    if (editorEl === null || menu === null || typeof window === 'undefined') return;
    const syncMenuMaxH = () => {
      const top = editorEl.getBoundingClientRect().top;
      const headerEl = document.querySelector<HTMLElement>('[data-main-header], header');
      const ceiling = headerEl !== null ? Math.max(48, headerEl.getBoundingClientRect().bottom) : 48;
      // Reserve 14px below the actual rendered WorkspaceHeader bottom (including
      // safe-area top inset) so `/` or `@` menus never slide underneath the header
      // on `/new` hero or IME-shrunk screens (P1-3).
      const available = Math.max(96, Math.floor(top - ceiling - 14));
      editorEl.style.setProperty('--composer-menu-max-h', `${available}px`);
    };
    syncMenuMaxH();
    const vv = window.visualViewport;
    const styleObserver =
      typeof MutationObserver !== 'undefined' && typeof document !== 'undefined'
        ? new MutationObserver(syncMenuMaxH)
        : null;
    if (styleObserver !== null) {
      styleObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
    }
    window.addEventListener('resize', syncMenuMaxH);
    vv?.addEventListener('resize', syncMenuMaxH);
    vv?.addEventListener('scroll', syncMenuMaxH);
    return () => {
      styleObserver?.disconnect();
      window.removeEventListener('resize', syncMenuMaxH);
      vv?.removeEventListener('resize', syncMenuMaxH);
      vv?.removeEventListener('scroll', syncMenuMaxH);
    };
  }, [menu]);
  const dismissedTriggerRef = useRef<{ kind: 'slash' | 'mention'; start: number; query: string } | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const turnInFlightRef = useRef(false);
  // In-flight submits stay with the session (or the /new draft) that started
  // them. The visible latch is that owner's entry. A settle removes only its
  // own generation, so it cannot release another session or a newer submit.
  const sendFlightsRef = useRef(new Map<string, number>());
  const sendGenerationRef = useRef(0);
  // A slash-catalog wait has not been delivered yet. Leaving the session drops
  // that owner's token so the refetch cannot submit later or clear the next
  // session's own wait.
  const slashFlightsRef = useRef(new Map<string, number>());
  const slashGenerationRef = useRef(0);
  const composerAliveRef = useRef(true);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const sendNowRef = useRef(false);
  // One-shot queue-timing pick from the send-timing menu, consumed by the next
  // sendPrompt call (same latch shape as sendNowRef).
  const sendTimingRef = useRef<DeferredAppendTiming | undefined>(undefined);
  const [turnInFlight, setTurnInFlight] = useState(false);
  const [mentionQuery, setMentionQuery] = useState('');
  const [contextRebuildBusy, setContextRebuildBusy] = useState(false);
  const rebuildOwner = useMemo(() => ({}), [scopeId, meta?.server_id, meta?.started_at, sessionId]);
  const rebuildOwnerRef = useRef<object | undefined>(rebuildOwner);
  rebuildOwnerRef.current = rebuildOwner;
  useEffect(() => {
    rebuildOwnerRef.current = rebuildOwner;
    setContextRebuildBusy(false);
    return () => { rebuildOwnerRef.current = undefined; };
  }, [rebuildOwner]);
  // A slash-looking draft that resolved to nothing: send is held until the
  // user confirms plain-text shipping (typo guard) or edits the draft.
  const [slashConfirm, setSlashConfirm] = useState<{
    name: string;
    reason: 'unknown' | 'disabled';
  } | null>(null);
  const [slashCatalogPending, setSlashCatalogPending] = useState(false);
  const slashCatalogPendingRef = useRef(false);
  const skillCwd = agentProfileCatalogMode.mode === 'cwd' ? agentProfileCatalogMode.cwd : undefined;
  const skillCatalogReady = sessionId !== undefined || workspaceId !== undefined || agentProfileCatalogMode.mode !== 'disabled';
  const skillScope = JSON.stringify(sessionId !== undefined
    ? [scopeId, 'session', sessionId]
    : workspaceId !== undefined
      ? [scopeId, 'workspace', workspaceId]
      : [scopeId, 'draft', skillCwd]);
  const currentSlashDraftRef = useRef({ skillScope });
  currentSlashDraftRef.current = { skillScope };
  // Queue-edit remove is a two-step control: the first click arms the button
  // ("Remove?"), the second actually drops the queued message. The arm times
  // out so a stray hover never leaves a live one-click remove behind.
  const [queueEditRemoveArmed, setQueueEditRemoveArmed] = useState(false);
  const queueEditRemoveArmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (queueEditing) return;
    setQueueEditRemoveArmed(false);
    if (queueEditRemoveArmTimerRef.current !== null) {
      clearTimeout(queueEditRemoveArmTimerRef.current);
      queueEditRemoveArmTimerRef.current = null;
    }
  }, [queueEditing]);
  useEffect(
    () => () => {
      if (queueEditRemoveArmTimerRef.current !== null) clearTimeout(queueEditRemoveArmTimerRef.current);
    },
    [],
  );

  // C-1 input history: per-scope (session, or the /new draft's workspace),
  // memory-only, recorded at send time (see lib/drafts.ts). Browsing state is
  // refs — the recalled text renders through the controlled draft, so no UI
  // state needs a rerender of its own. `historySnapshotRef` holds the
  // pre-browse draft that Escape / ArrowDown-past-the-end restores.
  const historyKey = sessionId ?? (workspaceId !== undefined ? `workspace:${workspaceId}` : undefined);
  const inputHistory = historyKey !== undefined ? readInputHistory(historyKey) : [];
  const historyIndexRef = useRef<number | null>(null);
  const historySnapshotRef = useRef('');
  const recalledCaretUntouchedRef = useRef(false);
  const recalledCaretPosRef = useRef<number | null>(null);

  // C-2 skill preview: the slash row under the pointer wins over the
  // keyboard-active row; null falls back to activeIndex.
  const [slashHoverIndex, setSlashHoverIndex] = useState<number | null>(null);

  const embedMode = useEmbedMode();
  const modelsQuery = useQuery({
    queryKey: ['models'],
    queryFn: () => fallbackOnEmbedForbidden(embedMode, () => client.listModels(), () => ({ items: [] })),
    enabled: !deferSecondaryBoot,
    staleTime: 60_000,
    retry: (failureCount, error) => shouldRetryInEmbed(embedMode, error, retryCatalog(failureCount, error)),
    retryDelay: catalogRetryDelay,
    refetchInterval: catalogRefetchInterval,
  });
  const models = modelsQuery.data?.items ?? [];
  const aliases = modelsQuery.data?.aliases ?? [];

  const frozenMenuQuery = useQuery({
    queryKey: ['agentCapabilities', { session_id: sessionId, agent_id: agentId }],
    queryFn: () => client.getAgentCapabilities({ session_id: sessionId!, agent_id: agentId }),
    enabled: secondaryReady && sessionId !== undefined,
    staleTime: 30_000,
    retry: retryCatalog,
    retryDelay: catalogRetryDelay,
  });
  const frozenProfile = frozenMenuQuery.data?.profile;
  const normalizedModel = normalizeSelectableModelAlias(model);
  const normalizedDefaultModel =
    normalizeSelectableModelAlias(defaultModel) ?? normalizeSelectableModelAlias(frozenProfile?.model);
  const normalizedServerDefaultModel = normalizeSelectableModelAlias(serverDefaultModel);

  // Model picker options: the inherit entry first, then the catalog grouped
  // by provider display label (buildCatalogModelOptions). The inherit row
  // resolves its target against the catalog so an ambiguous bare alias still
  // shows who will serve it; its provider rides the second line.
  const providerGroupLabel = useProviderGroupLabel();
  const catalogModelOptions: readonly SearchableSelectOption[] = useMemo(
    () => {
      const inheritTargetId = normalizedDefaultModel ?? normalizedServerDefaultModel;
      const inheritResolved =
        inheritTargetId !== undefined ? resolveCatalogModel(models, inheritTargetId) : undefined;
      const inheritDisplay = inheritResolved?.display_name ?? inheritTargetId ?? t('composer.unknown');
      const inheritHint = [
        inheritResolved !== undefined ? providerGroupLabel(inheritResolved.provider_id) : undefined,
        inheritTargetId !== undefined && inheritTargetId !== inheritDisplay ? inheritTargetId : undefined,
      ].filter((part) => part !== undefined).join(' · ');
      return [
        {
          value: '',
          label:
            normalizedDefaultModel !== undefined
              ? t('composer.inheritSession', { model: inheritDisplay })
              : t(
                  modelSource === 'local-default'
                    ? 'composer.inheritLocal'
                    : 'composer.inheritServer',
                  { model: inheritDisplay },
                ),
          hint: inheritHint !== '' ? inheritHint : undefined,
          disabled: inheritResolved?.enabled === false,
          badges: inheritResolved !== undefined ? modelFactBadges(inheritResolved, t) : undefined,
          title: inheritResolved !== undefined ? modelTooltip(inheritResolved) : inheritTargetId,
        },
        ...buildAliasModelOptions(aliases, models, t, {
          groupLabel: providerGroupLabel,
          currentId: modelBinding?.kind === 'alias' ? modelBinding.ref : normalizedDefaultModel,
        }),
        ...buildCatalogModelOptions(models, t, { groupLabel: providerGroupLabel, currentId: normalizedDefaultModel }),
      ];
    },
    [aliases, models, modelBinding, normalizedDefaultModel, normalizedServerDefaultModel, modelSource, providerGroupLabel, t],
  );

  // The effective catalog validates selections without erasing them on an
  // unavailable server or directory; the picker remains a recovery path.
  const agentProfilesQuery = useQuery({
    queryKey: agentProfileCatalogQueryKey(agentProfileCatalogMode),
    queryFn: () => fallbackOnEmbedForbidden(
      embedMode,
      () => loadAgentProfileCatalog(client, agentProfileCatalogMode),
      () => ({ items: [], complete: true }),
    ),
    enabled: !deferSecondaryBoot && agentProfileCatalogMode.mode !== 'disabled',
    staleTime: 60_000,
    retry: (failureCount, error) => shouldRetryInEmbed(embedMode, error, retryCatalog(failureCount, error)),
    retryDelay: catalogRetryDelay,
    refetchInterval: (query) => catalogRefetchInterval(query) || agentProfileCatalogRefetchInterval(query),
  });
  // The engine catalog behind the execution panel. Empty while loading or on a
  // server without the route; the native engine is always offered regardless.
  const executorCatalog = useExecutorCatalog();

  const fromFile = execution?.profile_file !== undefined;
  const validateFile = fromFile && (sessionId === undefined || executionPending);
  const filePreviewQuery = useProfileFilePreview(validateFile ? execution?.profile_file : undefined, agentProfileCatalogMode);
  const selectedProfileName = fromFile
    ? filePreviewQuery.data?.profile.name ?? frozenProfile?.name ?? execution!.profile_file!
    : agentProfile ?? frozenProfile?.name ?? DEFAULT_AGENT_PROFILE;
  const catalogProfile = agentProfilesQuery.data?.items.find((item) => item.name === selectedProfileName);
  const effectiveDelegationPosition = delegationPosition ?? (agentId === 'main' ? 'main' : 'sub');
  // A pending file is its own declaration, even if a catalog profile has the same name.
  // A bound file keeps its frozen domain until the next message rebinds it.
  const modelProjection = fromFile
    ? validateFile ? filePreviewQuery.data?.profile : frozenProfile
    : sessionId === undefined ? catalogProfile
      : frozenProfile?.name === selectedProfileName ? frozenProfile
        : frozenProfile !== undefined ? catalogProfile : effectiveDelegationPosition === 'main' ? undefined : { restrict_models_to_menu: true };
  const modelSelectionPosition = effectiveDelegationPosition;
  const selectionDefaultModel = validateFile
    ? normalizeSelectableModelAlias(filePreviewQuery.data?.profile.pinned_model_alias) ?? normalizedServerDefaultModel
    : normalizedDefaultModel;
  const modelOptions: readonly SearchableSelectOption[] = useMemo(() => {
    const projection: Parameters<typeof projectedProfileModelState>[0] = modelProjection;
    const mainConstrained = projection?.model_constraints_active ?? (
      projection?.restrict_models_to_menu === true
      || projection?.allowed_models !== undefined
      || (projection?.deny_models?.length ?? 0) > 0
    );
    const projectionActive = modelSelectionPosition === 'main'
      ? (mainConstrained && projection?.effective_model_aliases !== undefined)
      : (projection?.effective_model_aliases !== undefined || projection?.restrict_models_to_menu === true);

    // Fast path: when no profile model constraint applies and no explicit file
    // preview rewrites row 0, return `catalogModelOptions` directly in O(1)
    // instead of rescanning 10,000 models.
    if (!projectionActive && !validateFile) {
      return catalogModelOptions;
    }

    const effectiveAliases = projection?.effective_model_aliases;
    const modelById = new Map<string, (typeof models)[number]>();
    const modelByRemote = new Map<string, (typeof models)[number]>();
    for (let i = 0; i < models.length; i += 1) {
      const m = models[i]!;
      if (!modelById.has(m.id)) modelById.set(m.id, m);
      if (!modelByRemote.has(m.remote_id)) modelByRemote.set(m.remote_id, m);
    }
    const resolveFast = (alias: string | undefined): string | undefined => {
      const normalized = normalizeSelectableModelAlias(alias);
      if (normalized === undefined) return undefined;
      return modelById.get(normalized)?.id ?? modelByRemote.get(normalized)?.id ?? normalized;
    };
    const effectiveIdentitySet = effectiveAliases === undefined
      ? undefined
      : new Set(effectiveAliases.map((alias: string) => resolveFast(alias) ?? alias));
    const declaredMenuIdentities = projection?.restrict_models_to_menu === true
      && projection.declared_model_menu !== undefined
      ? new Set(projection.declared_model_menu.identities)
      : undefined;

    return catalogModelOptions.map((option) => {
      const rawTarget = option.value === '' ? selectionDefaultModel ?? normalizedServerDefaultModel : option.value;
      const target = aliases.find((alias) => alias.name === rawTarget)?.primary_model ?? rawTarget;
      const inheritedFileModel = validateFile && option.value === '' && target !== undefined
        ? resolveCatalogModel(models, target)
        : undefined;
      const row = validateFile && option.value === '' ? { ...option,
        label: t('composer.inheritSession', { model: inheritedFileModel?.display_name ?? target ?? t('composer.unknown') }),
        hint: inheritedFileModel === undefined ? target : providerGroupLabel(inheritedFileModel.provider_id), title: target,
      } : option;
      if (!projectionActive) return row;

      const normalizedTarget = normalizeSelectableModelAlias(target);
      let state: 'allowed' | 'warning' | 'blocked' | 'unknown';
      if (effectiveIdentitySet === undefined) {
        state = projection?.restrict_models_to_menu === true ? 'unknown' : 'allowed';
      } else if (normalizedTarget === undefined) {
        state = modelSelectionPosition === 'main' ? 'allowed' : 'blocked';
      } else {
        const identity = resolveFast(normalizedTarget) ?? normalizedTarget;
        state = effectiveIdentitySet.has(identity)
          ? 'allowed'
          : modelSelectionPosition === 'main' ? 'warning' : 'blocked';
      }
      if (state === 'allowed') return row;

      const identity = normalizedTarget === undefined ? undefined : resolveFast(normalizedTarget) ?? normalizedTarget;
      const outsideMenu = declaredMenuIdentities !== undefined && identity !== undefined && !declaredMenuIdentities.has(identity);
      const source = `profile:${selectedProfileName}${outsideMenu ? '.restrict_models_to_menu' : ''}`;
      const reason = state === 'unknown' ? t('st.profiles.menuPreviewUnavailable')
        : t(state === 'warning' ? 'selection.modelMenuWarning' : 'selection.modelMenuBlocked', { source });
      return {
        ...row, disabled: state === 'blocked',
        hint: state === 'unknown' || source === row.hint ? undefined : source,
        description: reason, title: [row.title ?? row.label, reason].join('\n'),
      };
    });
  }, [catalogModelOptions, aliases, modelProjection, models, selectionDefaultModel, normalizedServerDefaultModel, selectedProfileName, modelSelectionPosition, validateFile, providerGroupLabel, t]);
  const selectedExecution = execution ?? boundExecution;
  const externalExecution = selectedExecution !== undefined && !isNativeExecutor(selectedExecution.executor);
  const executorId = externalExecution ? selectedExecution.executor : undefined;
  const bareExternal = externalExecution && selectedExecution.profile === undefined;
  const explicitProfileChoice = sessionId === undefined || agentProfilePending === true;
  const validateProfile = !fromFile && !bareExternal && explicitProfileChoice && agentProfile !== undefined && agentProfileCatalogMode.mode !== 'disabled';
  const validatingModel = externalExecution
    ? (typeof selectedExecution.overrides?.model === 'string' ? selectedExecution.overrides.model : undefined)
    : normalizedModel || selectionDefaultModel || normalizedServerDefaultModel;
  const validatingAlias = !externalExecution && validatingModel !== undefined
    ? aliases.find((alias) => alias.name === validatingModel)
    : undefined;
  const resolvedValidatingModel = validatingAlias?.primary_model ?? validatingAlias?.targets[0]?.model ?? validatingModel;
  const modelRuleSource = projectedProfileModelRuleSource(modelProjection, models, resolvedValidatingModel, selectedProfileName);
  const modelUnresolvedPending = validatingModel === undefined
    && (modelsQuery.isPending || frozenMenuQuery.isPending || normalizedServerDefaultModel === undefined);
  const modelDomainState = externalExecution
    ? 'allowed'
    : projectedProfileModelState(modelProjection, models, resolvedValidatingModel, modelSelectionPosition, {
        unresolvedPending: modelUnresolvedPending,
      });
  const invalidModelDomain = modelDomainState === 'blocked'
    || (modelDomainState === 'unknown' && !(modelUnresolvedPending && !frozenMenuQuery.isError));
  const queryClient = useQueryClient();
  const executorModelsKey = ['executor-models', connectionId, scopeId, executorId] as const;
  const executorRefresh = useMutation({
    mutationFn: ({ id }: { id: string; key: readonly unknown[] }) => client.klient.rest!.executors.refreshModels(id),
    onSuccess: (response, variables) => { queryClient.setQueryData(variables.key, response); },
  });
  const executorRefreshCurrent = executorRefresh.variables?.key.join('\0') === executorModelsKey.join('\0');
  const executorModelsQuery = useQuery({
    queryKey: executorModelsKey,
    queryFn: () => client.klient.rest!.executors.getModels(executorId!),
    enabled: executorId !== undefined,
    staleTime: 60_000,
    retry: false,
  });
  const executorModelResponse = executorModelsQuery.data;
  const capabilityExecution = boundExecution ?? execution;
  const boundExecutorId = capabilityExecution !== undefined && !isNativeExecutor(capabilityExecution.executor)
    ? capabilityExecution.executor
    : undefined;
  const boundExecutorModelsQuery = useQuery({
    queryKey: ['executor-models', connectionId, scopeId, boundExecutorId],
    queryFn: () => client.klient.rest!.executors.getModels(boundExecutorId!),
    enabled: boundExecutorId !== undefined,
    staleTime: 60_000,
    retry: false,
  });
  const capabilityNow = useExecutorCapabilityClock(
    executorModelResponse?.observed_at,
    boundExecutorModelsQuery.data?.observed_at,
  );
  const compactAvailability = useMemo((): ContextMeterCompactAvailability | undefined => {
    if (boundExecutorId === undefined) return undefined;
    if (engine?.advertisesCompact === true) return { available: true };
    const response = boundExecutorId === executorId ? executorModelResponse : boundExecutorModelsQuery.data;
    const control = mapExecutorCapabilities(response, capabilityNow).controls.manual_compact;
    if (control.kind === 'absent') return { available: false, reason: t('context.compactUnread') };
    if (isExecutorActionAvailable(control)) return { available: true };
    const reason = [
      t(control.kind === 'unavailable' ? 'context.compactUnavailable' : 'context.compactUnknown'),
      control.diagnostic,
    ].filter((part): part is string => part !== undefined && part !== '').join(' · ');
    return { available: false, reason };
  }, [boundExecutorId, engine?.advertisesCompact, executorId, executorModelResponse, boundExecutorModelsQuery.data, capabilityNow, t]);
  const executorCapabilities = mapExecutorCapabilities(executorModelResponse, capabilityNow);
  const executorModelValues = executorCapabilities.models.kind === 'ready' || executorCapabilities.models.kind === 'partial'
    ? executorCapabilities.models.values ?? [] : [];
  const executorModelOptions: readonly SearchableSelectOption[] = [
    ...(isMain ? [{ value: '', label: t('composer.engineModelFollow') }] : []),
    ...executorModelValues.map((value) => ({ value, label: value })),
    ...(validatingModel !== undefined && !executorModelValues.includes(validatingModel)
      ? [{ value: validatingModel, label: validatingModel }] : []),
  ];
  const executorModelWritable = isExecutorActionAvailable(executorCapabilities.controls.model_switch)
    && (executorCapabilities.models.kind === 'ready' || executorCapabilities.models.kind === 'partial');
  const writeExecutorModel = (next: string | undefined) => {
    if (!executorModelWritable) return;
    if (onChangeExecution !== undefined && selectedExecution !== undefined) {
      onChangeExecution({
        ...selectedExecution,
        overrides: { ...selectedExecution.overrides, model: next ?? null },
      });
      return;
    }
    return onChangeModel(next);
  };
  const catalogExecutorItem = executorId === undefined
    ? undefined
    : executorCatalog.find((entry) => entry.id === executorId);
  const executorModelThinkingLevels = engine?.modelThinkingLevels ?? catalogExecutorItem?.capabilities?.negotiated?.model_thinking_levels;
  const executorPermissionModes = engine?.permissionModes ?? catalogExecutorItem?.capabilities?.negotiated?.permission_modes;
  const nativeAutoPermission = externalExecution && executorPermissionModes?.includes('auto') === true;
  const executorGlobalEfforts = isExecutorActionAvailable(executorCapabilities.controls.thinking_switch)
    && (executorCapabilities.thinking_levels.kind === 'ready' || executorCapabilities.thinking_levels.kind === 'partial')
    ? executorCapabilities.thinking_levels.values : undefined;
  const executorEfforts = resolveExecutorModelThinkingLevels(
    validatingModel,
    executorModelThinkingLevels,
    executorGlobalEfforts,
  );
  const selectedModel = !externalExecution && resolvedValidatingModel !== undefined
    ? resolveCatalogModel(models, resolvedValidatingModel)
    : undefined;
  // An override holding a bare alias (e.g. a profile-pinned k3-256k) displays
  // as the resolved catalog row, so the trigger names the serving provider's
  // model instead of an unmatched raw id.
  const resolvedModelKey = !externalExecution && normalizedModel !== undefined
    ? resolveCatalogModel(models, normalizedModel)?.id
    : undefined;
  // Catalog reads enrich the selection; the server validates the submitted binding.
  const selectionCatalogError = (validateFile ? filePreviewQuery.error : null) ??
    [externalExecution ? null : modelsQuery.error, validateProfile ? agentProfilesQuery.error : null]
      .find((error) => error !== null && !isTransientCatalogError(error)) ?? null;
  const invalidFile = validateFile && filePreviewQuery.data !== undefined
    && (filePreviewQuery.data.profile.source_file === undefined || filePreviewQuery.data.profile.disabled);
  const invalidProfile = validateProfile && (catalogProfile === undefined
    ? agentProfilesQuery.isSuccess && agentProfilesQuery.data.complete !== false
    : !isConversationProfile(catalogProfile));
  const invalidModel = !externalExecution
    && engine === undefined
    && modelsQuery.isSuccess
    && modelsQuery.data?.aliasesComplete !== false
    && validatingModel !== undefined
    && selectedModel === undefined;
  const invalidEffort = !externalExecution && engine === undefined && modelsQuery.isSuccess && selectedModel !== undefined
    && effort !== undefined && !catalogModelSupportsEffort(selectedModel, effort);
  const isExternalClient = execution?.external_connection_id !== undefined;
  const selectionBlocked = !isExternalClient && (invalidFile || invalidProfile || invalidModel || invalidEffort || modelDomainState === 'blocked');

  // The composer mount survives route changes (the conversation shell owns
  // it). Menus, the slash confirm, undo, and a painted submit error belong
  // to the session that was on screen. An in-flight submit does not: the
  // button follows the owner now shown, so B is not stuck on A's promise and
  // returning to A while that promise is open keeps A's button disabled.
  const previousSessionIdRef = useRef(sessionId);
  useEffect(() => {
    composerAliveRef.current = true;
    return () => { composerAliveRef.current = false; };
  }, []);
  useEffect(() => {
    if (previousSessionIdRef.current === sessionId) return;
    slashFlightsRef.current.delete(sendOwnerKey(previousSessionIdRef.current));
    previousSessionIdRef.current = sessionId;
    const owner = sendOwnerKey(sessionId);
    const inFlight = sendFlightsRef.current.has(owner);
    turnInFlightRef.current = inFlight;
    setTurnInFlight(inFlight);
    const slashPending = slashFlightsRef.current.has(owner);
    slashCatalogPendingRef.current = slashPending;
    setSlashCatalogPending(slashPending);
    setAttachmentError(null);
    setMenu(null);
    dismissedTriggerRef.current = null;
    setSlashConfirm(null);
    // Session-scoped recall/undo state would otherwise leak A's entries into
    // B's draft surface (the composer mount survives route changes).
    historyIndexRef.current = null;
    undoStackRef.current = [];
    redoStackRef.current = [];
    lastUndoEditRef.current = null;
  }, [sessionId]);

  // Catalog browsing needs no session. Directory drafts use a read-only
  // snapshot; automatic drafts can already browse global skills and commands.
  // Session-only actions still depend on sessionId, not catalog availability.
  const skillsQuery = useQuery({
    queryKey: ['skills', skillScope],
    queryFn: () => sessionId !== undefined
      ? client.listSessionSkills(sessionId)
      : workspaceId !== undefined
        ? client.listWorkspaceSkills(workspaceId)
        : client.listDraftSkills(skillCwd),
    enabled: secondaryReady && skillCatalogReady,
    staleTime: 60_000,
    retry: false,
  });
  const skills = useMemo(() => skillsQuery.data?.skills ?? [], [skillsQuery.data?.skills]);
  const pluginGuiSlots = usePluginGuiSlots({ sessionId, workspaceId, enabled: secondaryReady });
  const pluginPromptInsertRef = useRef<(request: PluginPromptInsertRequest, replace?: boolean) => boolean>(() => false);
  const insertHere = useCallback((request: PluginPromptInsertRequest) => pluginPromptInsertRef.current(request), []);
  const localInsert = isMain ? undefined : insertHere;
  // The broker has session-scoped routes, not agent-scoped mutations.
  const composerSlots = useMemo(() => isMain
    ? pluginGuiSlots.slots
    : pluginGuiSlots.slots.filter(slot => !('action' in slot) || slot.action?.kind !== 'invoke_plugin_route'),
  [isMain, pluginGuiSlots.slots]);
  const { execute: executePluginSlotAction, busyKey: pluginSlotBusyKey } = useExecutePluginSlotAction(localInsert);
  const pluginPick = usePluginPicker(sessionId, workspaceId, secondaryReady);
  const mcpPick = useMcpPicker(sessionId, secondaryReady);
  const externalEngine = execution !== undefined && execution.executor !== undefined && execution.executor !== '' && execution.executor !== 'native'
    ? engineLabel(execution.executor, execution.executor, executorCatalog)
    : undefined;
  const slashMenuOpen = menu?.kind === 'slash';
  const refetchSkills = skillsQuery.refetch;
  const slashMenuWasOpenRef = useRef(false);
  useEffect(() => {
    const justOpened = slashMenuOpen && !slashMenuWasOpenRef.current;
    slashMenuWasOpenRef.current = slashMenuOpen;
    if (justOpened && skillCatalogReady && skillsQuery.isStale && !skillsQuery.isFetching) {
      void skillsQuery.refetch();
    }
  }, [slashMenuOpen, skillCatalogReady, skillsQuery.isStale, skillsQuery.isFetching, skillsQuery.refetch]);

  const availableSlashItems = useCallback(
    (catalog: typeof skills) => withoutUnhandledActions(
      withoutRefusedActions(
        buildSlashItems(catalog, {
          hasSession: sessionId !== undefined,
          pluginSlots: composerSlots,
          locale,
        }),
        engine,
      ),
      onSideQuestion !== undefined,
      onOpenBranch !== undefined,
      !isMain,
    ),
    [sessionId, composerSlots, locale, engine, onSideQuestion, onOpenBranch, isMain],
  );
  const slashItems = useMemo(() => availableSlashItems(skills), [availableSlashItems, skills]);
  const skillMenuItems = useMemo(() => slashItems.filter((item) => item.kind === 'skill'), [slashItems]);
  // Pre-compute lowercase slash search entries once per `slashItems` identity
  // so typing in `/` across 1,000+ skills filters in O(N) with zero sorting.
  const slashSearchIndex = useMemo(
    () => slashItems.map((item) => ({
      item,
      nameLower: item.name.toLowerCase(),
      descLower: item.description.toLowerCase(),
    })),
    [slashItems],
  );
  const slashMenuQuery = menu?.kind === 'slash' ? menu.query : '';
  const deferredSlashQuery = useDeferredValue(slashMenuQuery);
  const filteredSlashItems = useMemo(() => {
    if (menu?.kind !== 'slash') return [];
    const q = deferredSlashQuery.trim().toLowerCase();
    const inlineOnly = menu.inline;
    if (q === '') {
      const candidates = inlineOnly ? skillMenuItems : slashItems;
      return orderSlashItemsForDisplay(candidates);
    }
    const skillR0: SlashItem[] = [];
    const skillR1: SlashItem[] = [];
    const skillR2: SlashItem[] = [];
    const pluginR0: SlashItem[] = [];
    const pluginR1: SlashItem[] = [];
    const pluginR2: SlashItem[] = [];
    const actionR0: SlashItem[] = [];
    const actionR1: SlashItem[] = [];
    const actionR2: SlashItem[] = [];
    for (let i = 0; i < slashSearchIndex.length; i += 1) {
      const entry = slashSearchIndex[i]!;
      const { item } = entry;
      if (inlineOnly && item.kind !== 'skill') continue;
      let rank = -1;
      if (entry.nameLower.startsWith(q)) rank = 0;
      else if (entry.nameLower.includes(q)) rank = 1;
      else if (entry.descLower.includes(q)) rank = 2;
      if (rank < 0) continue;
      if (item.kind === 'skill') {
        if (rank === 0) skillR0.push(item);
        else if (rank === 1) skillR1.push(item);
        else skillR2.push(item);
      } else if (item.kind === 'plugin') {
        if (rank === 0) pluginR0.push(item);
        else if (rank === 1) pluginR1.push(item);
        else pluginR2.push(item);
      } else {
        if (rank === 0) actionR0.push(item);
        else if (rank === 1) actionR1.push(item);
        else actionR2.push(item);
      }
    }
    return [...skillR0, ...skillR1, ...skillR2, ...pluginR0, ...pluginR1, ...pluginR2, ...actionR0, ...actionR1, ...actionR2];
  }, [menu, slashItems, skillMenuItems, slashSearchIndex, deferredSlashQuery]);

  // Debounced file-picker query (fires only while the mention menu is open).
  useEffect(() => {
    if (menu?.kind !== 'mention') return;
    const timer = setTimeout(() => { setMentionQuery(menu.query); }, MENTION_DEBOUNCE_MS);
    return () => { clearTimeout(timer); };
  }, [menu]);
  const mentionScope = mentionScopeKey ?? sessionId ?? 'none';
  const fsFeed = useFsSearchFeed({
    scopeKey: mentionScope,
    query: mentionQuery,
    search: fsSearch ?? (() => Promise.resolve([])),
    enabled: menu?.kind === 'mention' && menu.query === mentionQuery && fsSearch !== undefined,
  });
  const lastMentionItemsRef = useRef<readonly FsSearchHit[]>([]);
  const lastMentionScopeRef = useRef(mentionScope);
  if (menu?.kind !== 'mention' || lastMentionScopeRef.current !== mentionScope) {
    lastMentionScopeRef.current = mentionScope;
    lastMentionItemsRef.current = [];
  } else if (menu.query === mentionQuery && !fsFeed.pendingInitial) {
    lastMentionItemsRef.current = fsFeed.items;
  }
  const mentionLoading = menu?.kind === 'mention' && fsSearch !== undefined && (menu.query !== mentionQuery || fsFeed.pendingInitial);
  const mentionItems = menu?.kind === 'mention'
    ? (menu.query === mentionQuery && !fsFeed.pendingInitial ? fsFeed.items : lastMentionItemsRef.current)
    : [];

  // Agent candidates (the `@` menu's agent groups) come from the server's
  // `GET /agents/references`, keyed to the same scope the profile catalog uses.
  // The server is the sole producer: it hides hard-policy blocks and returns
  // fixable faults as unavailable rows. Until 934's handler ships, the fixture
  // feeds this exact shape. The query needs the scope's profile name for the
  // workspace/cwd forms; the session form needs only ids.
  const agentReferenceScope = useMemo((): AgentReferenceCandidatesQuery | null => {
    if (sessionId !== undefined) return { session_id: sessionId, agent_id: agentId };
    if (agentProfileCatalogMode.mode === 'workspace') return { workspace_id: agentProfileCatalogMode.workspaceId, profile: selectedProfileName };
    if (agentProfileCatalogMode.mode === 'cwd') return { cwd: agentProfileCatalogMode.cwd, profile: selectedProfileName };
    return null;
  }, [sessionId, agentId, agentProfileCatalogMode, selectedProfileName]);
  const agentReferencesQuery = useQuery({
    queryKey: ['agent-references', connectionId, scopeId, agentReferenceScope],
    queryFn: () => client.klient.rest!.agents.referenceCandidates(agentReferenceScope!),
    enabled: menu?.kind === 'mention' && agentReferenceScope !== null,
    staleTime: 60_000,
    retry: false,
  });
  const agentCandidateList = useMemo(
    () => (agentReferencesQuery.data === undefined ? { groups: [], delegationAvailable: true } : groupAgentCandidates(agentReferencesQuery.data, t)),
    [agentReferencesQuery.data, t],
  );
  const filteredAgentGroups = useMemo(
    () => (menu?.kind === 'mention' ? filterAgentCandidates(agentCandidateList.groups, menu.query) : []),
    [menu, agentCandidateList],
  );
  const mentionAgentRows = useMemo(
    () => filteredAgentGroups.flatMap((group) => group.candidates),
    [filteredAgentGroups],
  );
  // The unified mention list rows: file hits first, then agent candidates.
  // The flat index drives ↑/↓, Enter and Tab across both groups as one list.
  type MentionRow =
    | { readonly kind: 'file'; readonly hit: FsSearchHit }
    | { readonly kind: 'agent'; readonly candidate: AgentReferenceCandidate };
  const mentionRows: readonly MentionRow[] = useMemo(
    () => [
      ...mentionItems.map((hit): MentionRow => ({ kind: 'file', hit })),
      ...mentionAgentRows.map((candidate): MentionRow => ({ kind: 'agent', candidate })),
    ],
    [mentionItems, mentionAgentRows],
  );
  const mentionRowCount = mentionRows.length;

  const menuRowCount = menu?.kind === 'slash' ? filteredSlashItems.length : mentionRowCount;
  const menuQuery = menu?.query ?? null;
  const isMenuRowDisabled = (index: number): boolean => {
    if (menu?.kind === 'slash') return filteredSlashItems[index]?.disabled === true;
    const row = mentionRows[index];
    return row !== undefined && row.kind === 'agent' && !row.candidate.available;
  };
  const firstEnabledMenuIndex = useMemo(() => {
    if (menu?.kind === 'slash') {
      const idx = filteredSlashItems.findIndex((item) => item.disabled !== true);
      return Math.max(idx, 0);
    }
    if (menu?.kind === 'mention') {
      const idx = mentionRows.findIndex((row) => row.kind === 'file' || row.candidate.available);
      return Math.max(idx, 0);
    }
    return 0;
  }, [menu?.kind, filteredSlashItems, mentionRows]);
  useEffect(() => {
    setActiveIndex(firstEnabledMenuIndex);
    setSlashHoverIndex(null);
  }, [menuQuery, menu?.kind, firstEnabledMenuIndex]);

  // C-2: the preview card follows the hovered row, else the keyboard-active
  // row; actions already show their whole one-liner inline, and a skill/plugin
  // with an empty description degrades to no card at all.
  const slashPreviewItem = useMemo(() => {
    if (menu?.kind !== 'slash') return null;
    const index = slashHoverIndex ?? activeIndex;
    const item = filteredSlashItems[Math.min(index, filteredSlashItems.length - 1)];
    if (
      item === undefined ||
      (item.kind !== 'skill' && item.kind !== 'plugin') ||
      item.description.trim() === ''
    ) {
      return null;
    }
    return item;
  }, [menu, filteredSlashItems, slashHoverIndex, activeIndex]);

  // Overlay registration keeps Escape scoped to the menu (not turn-abort).
  useEffect(() => {
    if (menu === null) return;
    return registerOverlay('composer-menu');
  }, [menu]);

  // Placeholder chips (image base64 still reading, file upload still in
  // flight) block sending so a quick Enter cannot silently drop content.
  const pendingAttachments = attachments.some(
    (attachment) =>
      (attachment.kind === 'image' && attachment.data === '') ||
      (attachment.kind === 'upload' && attachment.fileId === undefined),
  );

  // Edits bypass send-only model selection, but still wait for all media.
  const canSend = queueEditing || messageEditing
    ? (text.trim() !== '' || attachments.length > 0 || (annotations?.length ?? 0) > 0 || quoteItems.length > 0) &&
      !disabled && !sendDisabled && !turnInFlight && !pendingAttachments
    : (text.trim() !== '' ||
        attachments.length > 0 ||
        (annotations !== undefined && annotations.length > 0) ||
        (quoteItems.length > 0)) &&
      !disabled &&
      !sendDisabled &&
      !selectionBlocked &&
      !pendingAttachments &&
      !ssh.pending &&
      !turnInFlight &&
      !slashCatalogPending;

  // The chips band (quote/annotations/goal-mode/attachments/errors/typo
  // guard) only exists with content; it gates the wrapper's top padding above
  // the input.
  // The draft's resolved skill tokens (leading or inline), chipped in the tray
  // and tinted in the editor once completed. While the slash menu is open on a
  // token or a lone leading `/name` has no trailing whitespace yet, that token
  // stays unchipped until completed.
  const skillActivationEnabled = !externalExecution && onActivateSkill !== undefined;
  const resolvedDraftSkills = useMemo(() => {
    if (!skillActivationEnabled || !hasLeadingOrInlineSlash(text)) return EMPTY_DRAFT_SKILLS;
    const activeSlashEnd = menu?.kind === 'slash' ? menu.end : undefined;
    const raw = extractSlashSkillTokens(slashItems, text, {
      includeLeading: true,
      activeCursor: activeSlashEnd,
    });
    const occurrences = raw.occurrences.filter(
      (match) => !(match.start === 0 && match.end === text.length),
    );
    if (occurrences.length === 0) return EMPTY_DRAFT_SKILLS;
    const seen = new Set<string>();
    const activations = occurrences.filter((match) => {
      const key = match.skillName.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return { occurrences, activations };
  }, [skillActivationEnabled, slashItems, text, menu]);
  const draftSkills = resolvedDraftSkills.activations;
  const skillSpans = useMemo(
    () => (resolvedDraftSkills.occurrences.length === 0
      ? EMPTY_SKILL_SPANS
      : resolvedDraftSkills.occurrences.map((match) => ({
          start: match.start,
          end: match.end,
          skillName: match.skillName,
        }))),
    [resolvedDraftSkills.occurrences],
  );
  const removeDraftSkill = (skillName: string) => {
    const matches = resolvedDraftSkills.occurrences
      .filter((match) => match.skillName.toLowerCase() === skillName.toLowerCase())
      .toSorted((a, b) => b.start - a.start);
    if (matches.length === 0) return;
    pushUndoSnapshot({ text, cursor: lastCursorRef.current });
    historyIndexRef.current = null;
    let nextText = text;
    let nextCursor = lastCursorRef.current;
    for (const match of matches) {
      const removed = removeSkillToken(nextText, match);
      nextText = removed.text;
      nextCursor = removed.cursor;
    }
    applyTextChange(nextText, nextCursor);
  };
  // Conversation links in the draft — threads and rooms alike: one tray chip
  // each, a tinted token in the text, and whole-link deletion.
  const conversationRefs = useMemo(
    () => (hasConversationRefCandidate(text) ? findConversationRefs(text) : EMPTY_CONVERSATION_REFS),
    [text],
  );
  const agentRefs = useMemo(
    () => (text.includes('kiki://agents/') ? findAgentRefs(text) : EMPTY_AGENT_REFS),
    [text],
  );
  // Labels are presentation only; the editor, draft and submission share raw offsets.
  const backdropTokens = useMemo(
    () => (conversationRefs.length === 0 && agentRefs.length === 0
      ? EMPTY_BACKDROP_TOKENS
      : [
          ...conversationRefs.map((ref) => ({ start: ref.start, end: ref.end, raw: ref.raw, kind: ref.kind as string, profile: undefined as string | undefined })),
          ...agentRefs.map((ref) => ({ start: ref.start, end: ref.end, raw: ref.raw, kind: 'agent' as string, profile: ref.profile as string | undefined })),
        ].toSorted((a, b) => a.start - b.start || a.end - b.end)),
    [conversationRefs, agentRefs],
  );
  const threadRefs = useMemo(
    () => (conversationRefs.length === 0 ? EMPTY_CONVERSATION_REFS : conversationRefs.filter((ref) => ref.kind === 'session')),
    [conversationRefs],
  );
  const roomRefs = useMemo(
    () => (conversationRefs.length === 0 ? EMPTY_CONVERSATION_REFS : conversationRefs.filter((ref) => ref.kind === 'room')),
    [conversationRefs],
  );
  const threadRefIds = useMemo(
    () => (threadRefs.length === 0 ? EMPTY_STRING_IDS : threadRefs.map((ref) => ref.id)),
    [threadRefs],
  );
  const roomRefIds = useMemo(
    () => (roomRefs.length === 0 ? EMPTY_STRING_IDS : roomRefs.map((ref) => ref.id)),
    [roomRefs],
  );
  const fetchThreadSession = useCallback((id: string) => client.getSession(id), [client]);
  const fetchThreadHostId = useCallback(() => client.klient.global.threads.hostId(), [client]);
  const threadRefDirectory = useThreadRefDirectory(threadRefIds, fetchThreadSession, fetchThreadHostId, undefined, {
    refs: threadRefs,
    sourceWorkspaceId: workspaceId,
    sourceSessionId: sessionId,
  });
  const roomRefDirectory = useRoomRefDirectory(roomRefIds, roomRefFetcher(client), { refs: roomRefs });
  // The model gets the room's identity and what the client knows about it;
  // an unresolved room still carries its id and nothing invented.
  const roomRefInfoOf = useCallback(
    (roomId: string, ref?: ConversationRefMatch) => {
      const entry = roomRefDirectory.lookup(roomId, ref);
      return {
        id: roomId,
        space: entry.spaceLabel,
        hostId: entry.hostId,
        connectionId: entry.connectionId,
        localHomeId: entry.localHomeId,
        name: entry.name,
        memberCount: entry.memberCount,
      };
    },
    [roomRefDirectory],
  );
  // Token overlay labels: a referenced agent shows its candidate label (the
  // profile name before candidates load or for a stale reference); a linked
  // thread or room shows its title/name, falling back to the raw link when the
  // record is not loaded yet. The raw link stays in the (transparent) textarea
  // and is what gets sent.
  const agentLabelByProfile = useMemo(() => {
    const map = new Map<string, string>();
    for (const group of agentCandidateList.groups) {
      for (const candidate of group.candidates) {
        if (!map.has(candidate.profile)) map.set(candidate.profile, candidate.label);
      }
    }
    return map;
  }, [agentCandidateList]);
  const overlayTokens = useMemo(
    () => (backdropTokens.length === 0 ? EMPTY_OVERLAY_TOKENS : backdropTokens.map((ref) => {
      let label: string;
      let unresolved = false;
      if (ref.kind === 'agent') {
        label = `@${(ref.profile !== undefined ? agentLabelByProfile.get(ref.profile) : undefined) ?? ref.profile ?? ref.raw}`;
      } else if (ref.kind === 'session') {
        const matchedRef = conversationRefs.find((candidate) => candidate.raw === ref.raw);
        const refId = matchedRef?.id;
        const entry = matchedRef === undefined ? undefined : threadRefDirectory.lookup(matchedRef.id, matchedRef);
        const title = entry?.session?.title.trim();
        const spaceLabel = entry?.spaceLabel;
        if (title === undefined || title === '') {
          unresolved = true;
          label = refId === undefined
            ? ref.raw
            : spaceLabel !== undefined
              ? `@${spaceLabel} · ${shortRefId(refId)}`
              : `@${locale === 'zh' ? '会话' : 'Thread'} · ${shortRefId(refId)}`;
        } else {
          label = spaceLabel !== undefined ? `@${spaceLabel} · ${title}` : title;
        }
      } else if (ref.kind === 'room') {
        const matchedRef = conversationRefs.find((candidate) => candidate.raw === ref.raw);
        const refId = matchedRef?.id;
        const entry = matchedRef === undefined ? undefined : roomRefDirectory.lookup(matchedRef.id, matchedRef);
        const name = entry?.name?.trim();
        const spaceLabel = entry?.spaceLabel;
        if (name === undefined || name === '') {
          unresolved = true;
          label = refId === undefined
            ? ref.raw
            : spaceLabel !== undefined
              ? `@${spaceLabel} · ${shortRefId(refId)}`
              : `@${locale === 'zh' ? '群聊' : 'Room'} · ${shortRefId(refId)}`;
        } else {
          label = spaceLabel !== undefined ? `@${spaceLabel} · ${name}` : name;
        }
      } else {
        label = ref.raw;
      }
      return { ...ref, label, unresolved };
    })),
    [backdropTokens, agentLabelByProfile, conversationRefs, threadRefDirectory, roomRefDirectory, locale],
  );
  const pluginToolbarSlots = useMemo(
    () => (centerChrome && !queueEditing && !messageEditing
      ? selectComposerToolbarSlots(composerSlots)
      : []),
    [centerChrome, queueEditing, messageEditing, composerSlots],
  );
  const addMenuExtensionItems = useMemo<readonly AddMenuExtensionItem[]>(
    () => pluginToolbarSlots
      .filter((slot) => slot.action.kind !== 'open_plugin_panel')
      .map((slot) => {
      const key = `${slot.pluginId}:${slot.id}`;
      const label = resolvePluginLocalizedText(slot.label, locale);
      const tooltip = slot.tooltip === undefined ? label : resolvePluginLocalizedText(slot.tooltip, locale);
      const explicitIcon = (slot as { readonly icon?: string }).icon;
      const panelIdHint = slot.action.kind === 'open_plugin_panel' ? slot.action.panelId : undefined;
      const iconName = resolvePluginSlotIconName({
        icon: explicitIcon,
        pluginId: slot.pluginId,
        panelId: panelIdHint,
        fallback: 'plugin',
      });
      return {
        key,
        pluginId: slot.pluginId,
        slotId: slot.id,
        label,
        tooltip,
        badgeText: slot.badgeText,
        iconName,
        actionKind: slot.action.kind,
        onTrigger: () => {
          void executePluginSlotAction(
            {
              pluginId: slot.pluginId,
              label,
              action: slot.action,
              sessionId,
              workspaceId,
            },
            key,
          );
        },
      };
    }),
    [pluginToolbarSlots, locale, executePluginSlotAction, sessionId, workspaceId],
  );
  const hasPluginStatusCapsules =
    centerChrome &&
    composerSlots.some((slot) => slot.slot === 'status-capsule');
  const hasModeBanner = queueEditing;
  const payloadAttachments = attachments.filter((attachment) => attachment.kind !== 'ssh');
  const hasTray =
    draftSkills.length > 0 ||
    quoteItems.length > 0 ||
    (annotations !== undefined && annotations.length > 0) ||
    payloadAttachments.length > 0;
  const hasLayer2 = hasTray || attachmentError !== null || slashConfirm !== null;

  /**
   * Snapshot the pre-edit state. Any genuine edit clears the redo lane —
   * only undo/redo themselves may push without clearing.
   */
  const pushUndoSnapshot = (snapshot: ComposerUndoEntry) => {
    lastUndoEditRef.current = null;
    undoStackRef.current.push(snapshot);
    if (undoStackRef.current.length > UNDO_STACK_LIMIT) undoStackRef.current.shift();
    redoStackRef.current = [];
  };

  // ---- needs-you takeover ----
  // The card becomes the pending decision when there is nothing of the
  // user's in it: an empty draft (no text, attachments, quote or notes) and
  // no caret in the textarea. Otherwise a bar above the card offers it, and
  // a click on the bar takes over explicitly. "Back to input" releases the
  // card until the pending set grows again.
  const [inputFocused, setInputFocused] = useState(false);
  const inputFocusedRef = useRef(false);
  const [takeoverChoice, setTakeoverChoice] = useState<'take' | 'release' | null>(null);
  const needsYouCount = needsYou?.count ?? 0;
  const lastNeedsYouCountRef = useRef(needsYouCount);
  useEffect(() => {
    const previous = lastNeedsYouCountRef.current;
    lastNeedsYouCountRef.current = needsYouCount;
    // Everything answered: the next arrival starts from the default again.
    // A new arrival re-offers the card even after a release.
    if (needsYouCount === 0 || needsYouCount > previous) setTakeoverChoice((choice) => (choice === 'take' && needsYouCount > 0 ? choice : null));
  }, [needsYouCount]);
  const takeOverSeq = needsYou?.takeOverSeq;
  useEffect(() => {
    if (takeOverSeq !== undefined) setTakeoverChoice('take');
  }, [takeOverSeq]);
  const draftHasContent =
    text.trim() !== '' ||
    attachments.length > 0 ||
    (quoteItems.length > 0) ||
    (annotations !== undefined && annotations.length > 0);
  const takenOver =
    needsYou !== undefined && needsYouCount > 0 && !queueEditing &&
    (takeoverChoice === 'take' || (takeoverChoice === null && !draftHasContent && !inputFocused));
  const offerTakeover = needsYou !== undefined && needsYouCount > 0 && !takenOver && !queueEditing;
  const takeOver = () => {
    lastCursorRef.current = textareaRef.current?.selectionStart ?? lastCursorRef.current;
    setMenu(null);
    setTakeoverChoice('take');
    inputFocusedRef.current = false;
    setInputFocused(false);
  };
  const backToInput = () => {
    setTakeoverChoice('release');
    const cursor = lastCursorRef.current;
    requestAnimationFrame(() => {
      const node = textareaRef.current;
      if (node === null) return;
      const at = Math.min(cursor, node.value.length);
      node.focus();
      node.setSelectionRange(at, at);
    });
  };

  /** Write a local edit and its caret in one editor transaction, then mirror the controlled value. */
  const applyTextChange = (nextText: string, cursor: number) => {
    cancelDraftSyncTimer();
    setMenu(null);
    const nextValue = normalizeComposerText(nextText);
    const nextCursor = normalizeComposerText(nextText.slice(0, Math.max(0, Math.min(cursor, nextText.length)))).length;
    lastCursorRef.current = nextCursor;
    pendingEmitsRef.current.length = 0;
    if (valueRevision !== undefined || nextValue === normalizedPropValue) {
      liveTextRef.current = nextValue;
      lastCommittedRef.current = nextValue;
      lastEmittedRef.current = nextValue;
      externalValueRef.current = nextValue;
      externalRevisionRef.current += 1;
      if (localTextRef.current !== nextValue) setLocalText(nextValue);
    }
    const node = textareaRef.current;
    if (node !== null && !composingRef.current) {
      node.focus();
      node.setValueAndCursor(nextValue, nextCursor);
    }
    if (valueRevision !== undefined) {
      emitChange(nextValue);
    } else {
      lastEmittedRef.current = lastCommittedRef.current;
      onChangeRef.current(nextValue);
    }
  };

  // Outside inserts (the sidebar's "Add to conversation"): the snippet lands
  // at the last caret of this session's main composer, as one undo step.
  const insertAtCaretRef = useRef<(snippet: string) => boolean>(() => false);
  insertAtCaretRef.current = (snippet: string) => {
    if (disabled || queueEditing || composingRef.current) return false;
    const node = textareaRef.current;
    const focused = node !== null && document.activeElement === node.element;
    const selection = focused
      ? { start: node.selectionStart, end: node.selectionEnd }
      : { start: lastCursorRef.current, end: lastCursorRef.current };
    const currentText = liveTextRef.current;
    const next = insertThreadRef(currentText, selection, snippet);
    pushUndoSnapshot({ text: currentText, cursor: lastCursorRef.current });
    historyIndexRef.current = null;
    applyTextChange(next.text, next.cursor);
    return true;
  };
  useEffect(() => {
    if (sessionId === undefined || !isMain) return;
    return subscribeComposerInserts(sessionId, (snippet) => insertAtCaretRef.current(snippet));
  }, [sessionId, isMain]);

  pluginPromptInsertRef.current = (request, replace = false) => {
    if (disabled || queueEditing || messageEditing || composingRef.current) return false;
    const interpolated = interpolatePluginPromptText(request.text, request.args);
    if (interpolated.trim() === '') return false;
    if (request.submit === true) {
      if (sendDisabled || turnInFlightRef.current || pendingAttachments || selectionBlocked || ssh.pending || slashCatalogPendingRef.current) {
        return false;
      }
      setMenu(null);
      setSlashConfirm(null);
      pushUndoSnapshot({ text, cursor: lastCursorRef.current });
      historyIndexRef.current = null;
      applyTextChange('', 0);
      sendPrompt(interpolated);
      return true;
    }
    const separator = text === '' || /\s$/.test(text) ? '' : '\n';
    const nextText = replace ? interpolated : `${text}${separator}${interpolated}`;
    pushUndoSnapshot({ text, cursor: lastCursorRef.current });
    historyIndexRef.current = null;
    applyTextChange(nextText, nextText.length);
    return true;
  };
  useEffect(() => {
    if (!isMain) return;
    return subscribePluginPromptInserts(sessionId, (request) => pluginPromptInsertRef.current(request));
  }, [sessionId, isMain]);

  const undoEdit = () => {
    const entry = undoStackRef.current.pop();
    if (entry === undefined) return;
    lastUndoEditRef.current = null;
    redoStackRef.current.push({ text: liveTextRef.current, cursor: lastCursorRef.current });
    historyIndexRef.current = null;
    applyTextChange(entry.text, entry.cursor);
  };

  const redoEdit = () => {
    const entry = redoStackRef.current.pop();
    if (entry === undefined) return;
    lastUndoEditRef.current = null;
    undoStackRef.current.push({ text: liveTextRef.current, cursor: lastCursorRef.current });
    historyIndexRef.current = null;
    applyTextChange(entry.text, entry.cursor);
  };

  /**
   * C-1 recall walk. ↑ steps to an older prompt only when the caret is at the
   * start of the text; ↓ steps newer, and ↓ past the newest entry hands the
   * pre-browse draft back, only when the caret is at the end. A wrapped line
   * is not the start. The same edges apply while already browsing. Returns
   * false when the keypress is not ours so the caret keeps its native move.
   */
  const recallHistory = (delta: -1 | 1): boolean => {
    if (inputHistory.length === 0) return false;
    const node = textareaRef.current;
    if (node === null || node.selectionStart !== node.selectionEnd) return false;
    const atStart = node.selectionStart === 0;
    const atEnd = node.selectionStart === node.value.length;
    if (historyIndexRef.current === null) {
      if (delta !== -1 || !atStart) return false;
      historySnapshotRef.current = liveTextRef.current;
      historyIndexRef.current = inputHistory.length - 1;
    } else {
      const canStepOlder = delta === -1 && (atStart || (atEnd && recalledCaretUntouchedRef.current));
      const canStepNewer = delta === 1 && (atEnd || (atStart && recalledCaretUntouchedRef.current));
      if (!canStepOlder && !canStepNewer) return false;
      const next = historyIndexRef.current + delta;
      if (next >= inputHistory.length) {
        historyIndexRef.current = null;
        recalledCaretUntouchedRef.current = false;
        recalledCaretPosRef.current = null;
        applyTextChange(historySnapshotRef.current, historySnapshotRef.current.length);
        return true;
      }
      if (next < 0) return true;
      historyIndexRef.current = next;
    }
    const entry = inputHistory[historyIndexRef.current] ?? '';
    recalledCaretUntouchedRef.current = true;
    recalledCaretPosRef.current = entry.length;
    applyTextChange(entry, entry.length);
    return true;
  };

  /** Escape while browsing: exit and restore the pre-browse draft. */
  const exitHistoryRecall = (): boolean => {
    if (historyIndexRef.current === null) return false;
    const snapshot = historySnapshotRef.current;
    historyIndexRef.current = null;
    applyTextChange(snapshot, snapshot.length);
    return true;
  };

  /**
   * Every real hand-off (prompt or skill activation) records the submitted
   * text for ↑ recall under the session key captured when the send started.
   * The error clear, recall cursor, and undo snapshot touch the resident
   * composer. Those run only while this submit is still the visible
   * generation: a VS Code prepare that resolves after a session switch must
   * not seed the next draft's undo or clear its error. Local shortcut actions
   * (`/plan` …) are not sent, so they never land here.
   */
  const recordSubmission = (surface: boolean, submittedText = liveTextRef.current) => {
    if (historyKey !== undefined) pushInputHistory(historyKey, submittedText);
    if (!surface) return;
    setAttachmentError(null);
    historyIndexRef.current = null;
    pushUndoSnapshot({ text: submittedText, cursor: lastCursorRef.current });
  };
  const submissionVisible = (flight: SendFlight): boolean =>
    composerAliveRef.current
    && sendFlightsRef.current.get(flight.owner) === flight.generation
    && sendOwnerKey(sessionIdRef.current) === flight.owner;

  const runPluginCommand = (item: SlashItem, args?: string) => {
    const { pluginId, pluginAction: action } = item;
    if (pluginId === undefined || action === undefined) return;
    // Slash commands already have an owning composer. The session-wide insert
    // bus is for actions outside the composer, never for a sibling workspace.
    if (action.kind === 'insert_prompt') {
      if (!pluginPromptInsertRef.current({ text: action.text, submit: action.submit, args }, true)) {
        setAttachmentError(locale === 'zh' ? '当前无法插入提示词，请稍后重试。' : 'Cannot insert this prompt right now. Try again shortly.');
      }
      return;
    }
    clearDraftLocally();
    void executePluginSlotAction({ pluginId, label: `/${item.name}`, action, sessionId, workspaceId, args }, `${pluginId}:${item.slotId ?? item.name}`);
  };

  const runAction = (action: SlashActionId) => {
    switch (action) {
      case 'plan':
        // Plan and goal are exclusive: turning plan on disarms goal.
        if (!planMode) {
          onChangePlanMode(true);
          if (onChangeGoalMode !== undefined && goalMode) onChangeGoalMode(false);
          setLocalGoalArmed(false);
        } else {
          onChangePlanMode(false);
        }
        setAddView('mode');
        break;
      case 'goal':
        if (planMode) onChangePlanMode(false);
        if (onChangeGoalMode !== undefined) {
          onChangeGoalMode(true);
        } else {
          setLocalGoalArmed(true);
        }
        setAddView('mode');
        break;
      case 'new':
        void navigate('/new');
        break;
      case 'btw':
        onSideQuestion?.();
        break;
      case 'branch':
        onOpenBranch?.();
        break;
      case 'fork':
      case 'undo':
      case 'compact':
        onSessionAction?.(action);
        break;
    }
  };

  /** Accept the highlighted slash item: skills keep composing args, actions run. */
  const acceptSlashItem = (item: SlashItem) => {
    if (item.disabled === true || composingRef.current) return;
    const trigger = menu?.kind === 'slash' ? menu : null;
    dismissedTriggerRef.current = null;
    setMenu(null);
    // In edit modes, never execute ordinary new-message slash commands (E20);
    // only complete the slash token text so the user can edit verbatim.
    if (queueEditing || messageEditing) {
      if (trigger === null) return;
      const completed = completeSlashTrigger(text, trigger, item.name);
      pushUndoSnapshot({ text, cursor: lastCursorRef.current });
      applyTextChange(completed.text, completed.cursor);
      return;
    }
    if (item.kind === 'skill') {
      if (trigger === null) return;
      const completed = completeSlashTrigger(text, trigger, item.name);
      pushUndoSnapshot({ text, cursor: lastCursorRef.current });
      applyTextChange(completed.text, completed.cursor);
      return;
    }
    if (item.kind === 'plugin') {
      if (item.argumentHint !== undefined && trigger !== null) {
        const completed = completeSlashTrigger(text, trigger, item.name);
        pushUndoSnapshot({ text, cursor: lastCursorRef.current });
        applyTextChange(completed.text, completed.cursor);
        return;
      }
      runPluginCommand(item);
      return;
    }
    clearDraftLocally();
    if (item.action !== undefined) runAction(item.action);
  };

  /** Accept the highlighted file: chip it and lift the `@token` out of the text. */
  const acceptMentionItem = (hit: FsSearchHit) => {
    if (menu?.kind !== 'mention') return;
    const trigger = menu;
    dismissedTriggerRef.current = null;
    setMenu(null);
    const node = textareaRef.current;
    const cursor = node?.selectionStart ?? text.length;
    const next = text.slice(0, trigger.start) + text.slice(cursor);
    pushUndoSnapshot({ text, cursor: lastCursorRef.current });
    applyTextChange(next, trigger.start);
    const currentAttachments = attachmentBaselineRef.current;
    if (!hasMention(currentAttachments, hit.path)) {
      updateAttachments([
        ...currentAttachments,
        { kind: 'file', path: hit.path, name: hit.name, isDir: hit.kind === 'directory' },
      ]);
    }
  };

  /** Accept the highlighted mention row, whether it is a file hit or an agent. */
  const acceptMentionRow = (row: MentionRow) => {
    if (row.kind === 'file') acceptMentionItem(row.hit);
    else acceptMentionAgent(row.candidate);
  };

  /**
   * Accept the highlighted agent target: replace the `@query` trigger text with
   * the server's `reference` link verbatim. An unavailable target is dimmed and
   * cannot be picked. The link stays in the draft text (not an attachment), so
   * it survives queue edit/resend and the backend reads it on send.
   */
  const acceptMentionAgent = (candidate: AgentReferenceCandidate) => {
    if (menu?.kind !== 'mention' || !candidate.available) return;
    const trigger = menu;
    dismissedTriggerRef.current = null;
    setMenu(null);
    const node = textareaRef.current;
    const cursor = node?.selectionStart ?? text.length;
    pushUndoSnapshot({ text, cursor: lastCursorRef.current });
    historyIndexRef.current = null;
    const next = replaceMentionTriggerWithAgentRef(text, trigger, cursor, candidate.reference);
    applyTextChange(next.text, next.cursor);
  };

  /**
   * ＋ → Skills: the same `/name ` token the `/` picker completes, placed at
   * the start of the draft (skills activate from a leading token) with any
   * typed text kept as its args; caret after the token.
   */
  const insertSkillFromMenu = (item: SlashItem) => {
    if (item.disabled === true || composingRef.current) return;
    const rest = text.replace(/^\/\S*\s*/, '');
    const token = `/${item.name} `;
    const next = token + rest;
    pushUndoSnapshot({ text, cursor: lastCursorRef.current });
    applyTextChange(next, token.length);
  };

  /** ＋ → Mention a file: the same chip the `@` picker adds. */
  const mentionFromMenu = (hit: FsSearchHit) => {
    const currentAttachments = attachmentBaselineRef.current;
    if (!hasMention(currentAttachments, hit.path)) {
      updateAttachments([
        ...currentAttachments,
        { kind: 'file', path: hit.path, name: hit.name, isDir: hit.kind === 'directory' },
      ]);
    }
    requestAnimationFrame(() => { textareaRef.current?.focus(); });
  };

  /**
   * A committed pick in a toolbar picker (model, profile, persona) hands the
   * keyboard back to the editor the same way: the picker's close leaves focus
   * on its trigger, where the next keystroke typed nothing — or a bare y/n
   * reached a pending approval. Escape / cancel do not call this, so keyboard
   * users who dismiss a menu stay on its trigger. The move happens on the next
   * frame and only if focus is still on that trigger, so a confirm dialog the
   * pick opened, or a click elsewhere meanwhile, keeps what it took. Never on
   * touch: focusing the editor there raises the software keyboard.
   */
  const focusEditorAfterPick = () => {
    if (isCoarsePointer()) return;
    const trigger = document.activeElement;
    requestAnimationFrame(() => {
      const input = textareaRef.current;
      if (input === null || input.disabled || document.activeElement !== trigger || anyOverlayOpen()) return;
      input.focus();
    });
  };

  type SelectedAttachmentFile = {
    readonly name: string;
    readonly size: number;
    readonly type: string;
    read(): Promise<File>;
  };

  const readyAttachmentFiles = (files: readonly File[]): SelectedAttachmentFile[] =>
    files.map((file) => ({
      name: file.name,
      size: file.size,
      type: file.type,
      read: () => Promise.resolve(file),
    }));

  const addImageFiles = (files: readonly SelectedAttachmentFile[]) => {
    // Reserve stubs against the synchronous baseline before starting reads.
    // A second paste in this same tick therefore sees the first paste's count
    // and byte total even though the controlled prop has not rerendered yet.
    const reservation = reserveImageFiles(files, attachmentBaselineRef.current);
    if (reservation.accepted.length === 0) {
      if (reservation.lastProblem !== null) {
        setAttachmentError(issueText(locale, reservation.lastProblem));
      }
      return;
    }
    setAttachmentError(null);
    attachmentBaselineRef.current = reservation.next;
    const { accepted } = reservation;
    const stubs: readonly ComposerAttachment[] = reservation.stubs;
    // Loading stubs land immediately (chips render + caps reserve); the async
    // reads replace them by identity through updater writes, so back-to-back
    // pastes cannot drop each other's images the way stale render closures did.
    updateAttachments((current) => [...current, ...stubs]);
    void Promise.allSettled(
      accepted.map(async (file) => fileToImageAttachment(await file.read())),
    ).then((results) => {
      if (!ownsReservedAttachmentResult()) return;
      let firstError: unknown;
      updateAttachments((current) =>
        current.flatMap((item) => {
          const stubIndex = stubs.indexOf(item);
          if (stubIndex === -1) return [item];
          const result = results[stubIndex];
          if (result?.status === 'fulfilled') return [result.value];
          if (result?.status === 'rejected' && firstError === undefined) firstError = result.reason;
          return [];
        }),
      );
      if (firstError !== undefined && ownsAttachmentResult()) {
        setAttachmentError(errorText(locale, firstError));
      }
    });
  };

  const addUploadFiles = (files: readonly SelectedAttachmentFile[]) => {
    // Same synchronous-reservation contract as addImageFiles: stubs land
    // immediately and are replaced by identity once `POST /files` answers.
    const reservation = reserveUploadFiles(files, attachmentBaselineRef.current);
    if (reservation.accepted.length === 0) {
      if (reservation.lastProblem !== null) {
        setAttachmentError(issueText(locale, reservation.lastProblem));
      }
      return;
    }
    setAttachmentError(null);
    attachmentBaselineRef.current = reservation.next;
    const { accepted } = reservation;
    const stubs = reservation.stubs;
    updateAttachments((current) => [...current, ...stubs]);
    for (const [index, file] of accepted.entries()) {
      const stub = stubs[index];
      if (stub === undefined) continue;
      file
        .read()
        .then((contents) => client.uploadFile(contents, sessionId))
        .then((meta) => {
          if (!ownsReservedAttachmentResult()) return;
          updateAttachments((current) =>
            current.map((item) => (item === stub ? { ...stub, fileId: meta.id } : item)),
          );
        })
        .catch((error: unknown) => {
          if (!ownsReservedAttachmentResult()) return;
          updateAttachments((current) => current.filter((item) => item !== stub));
          if (!ownsAttachmentResult()) return;
          setAttachmentError(
            `${issueText(locale, { key: 'attach.uploadFailed', params: { name: file.name } })} — ${errorText(locale, error)}`,
          );
        });
    }
  };

  // Late async arrivals (native picker resolving after the composer turned
  // disabled, a queued file-input change) must not add attachments.
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  // Preserve exact single-pass order for mixed image + file selections/pastes.
  const addFiles = (files: readonly SelectedAttachmentFile[]) => {
    if (disabledRef.current || !ownsAttachmentResult()) return;
    let rejectedImages = false;
    let batchKind: 'image' | 'upload' | null = null;
    let batch: SelectedAttachmentFile[] = [];
    const flushBatch = () => {
      if (batch.length === 0 || batchKind === null) return;
      if (batchKind === 'image') addImageFiles(batch);
      else addUploadFiles(batch);
      batch = [];
      batchKind = null;
    };
    for (const file of files) {
      const isImage = ACCEPTED_IMAGE_MIMES.includes(file.type);
      if (isImage && engine?.images === false) {
        rejectedImages = true;
        continue;
      }
      const kind = isImage ? 'image' : 'upload';
      if (batchKind !== null && batchKind !== kind) flushBatch();
      batchKind = kind;
      batch.push(file);
    }
    flushBatch();
    if (rejectedImages) {
      setAttachmentError(t('composer.engineNoImages', { engine: engine!.label }));
    }
  };
  // Serialize rapid consecutive pastes so paste #1 always reserves its
  // attachment slot before paste #2 commits, preserving true paste order even
  // when async clipboard reads resolve out of order.
  const pasteQueueRef = useRef<Promise<void>>(Promise.resolve());
  pasteContentRef.current = (read) => {
    const node = textareaRef.current;
    if (node === null || node.disabled) return Promise.resolve();
    const draft = { ...pasteDraftRef.current, text: liveTextRef.current };
    const selection = { start: node.selectionStart ?? lastCursorRef.current, end: node.selectionEnd ?? lastCursorRef.current };
    const run = async () => {
      if (disabledRef.current || textareaRef.current !== node || node.disabled) return;
      setAttachmentError(null);
      try {
        const native = await host.readClipboardFiles?.();
        const browser = native === null || native === undefined ? await read() : null;
        const latest = { ...pasteDraftRef.current, text: liveTextRef.current };
        if (!ownsAttachmentResult() || textareaRef.current !== node || node.disabled || latest.sessionId !== draft.sessionId || latest.connectionId !== draft.connectionId || latest.scopeId !== draft.scopeId) return;
        const paths = [...(native?.paths ?? [])];
        const media = [...(native?.media ?? [])];
        let missingPaths = false;
        for (const file of browser?.files ?? []) {
          const type = pastedMediaType(file);
          if (type !== null) {
            media.push({ name: file.name, size: file.size, type, read: () => Promise.resolve(file.type === type ? file : new File([file], file.name, { type })) });
          } else {
            const path = (file as File & { path?: unknown }).path;
            if (typeof path === 'string' && /^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(path)) paths.push(path);
            else missingPaths = true;
          }
        }
        if (media.length > 0) addFiles(media);
        const plain = browser?.text ?? '';
        if (latest.text !== draft.text) {
          if (plain !== '' || paths.length > 0 || media.length === 0) {
            setAttachmentError(t('composer.pasteDraftChanged'));
          }
          return;
        }
        let next = { text: draft.text, cursor: selection.start };
        if (plain !== '') {
          next = { text: draft.text.slice(0, selection.start) + plain + draft.text.slice(selection.end), cursor: selection.start + plain.length };
        }
        if (paths.length > 0) {
          next = insertDroppedPaths(next.text, plain === '' ? selection : { start: next.cursor, end: next.cursor }, paths);
        }
        if (next.text !== draft.text) {
          pushUndoSnapshot({ text: draft.text, cursor: selection.start });
          historyIndexRef.current = null;
          applyTextChange(next.text, next.cursor);
        }
        if (missingPaths) setAttachmentError(t('composer.pastePathUnavailable'));
      } catch (error) {
        if (ownsAttachmentResult()) setAttachmentError(errorText(locale, error));
      }
    };
    const chained = pasteQueueRef.current.then(run, run);
    pasteQueueRef.current = chained;
    return chained;
  };

  /**
   * Explicit Attach keeps its upload meaning for all files. The desktop shell
   * opens its native dialog; the browser uses a hidden input. Clipboard media
   * shares the same caps and chips, while ordinary pasted files insert paths.
   */
  const fileInputRef = useRef<HTMLInputElement>(null);
  const openAttachPicker = () => {
    if (disabled) return;
    if (host.pickFiles === undefined) {
      fileInputRef.current?.click();
      return;
    }
    void host.pickFiles()
      .then((files) => {
        if (files !== null && files.length > 0) addFiles(files);
      })
      .catch((error: unknown) => { if (ownsAttachmentResult()) setAttachmentError(errorText(locale, error)); });
  };

  // Drag-highlight depth counter: dragenter/dragleave fire on every child
  // boundary crossing, so a boolean would flicker the overlay off mid-drag.
  const dragDepthRef = useRef(0);
  const [dragActive, setDragActive] = useState(false);
  const dragHasFiles = (event: DragEvent) =>
    [...event.dataTransfer.types].includes('Files');

  /**
   * An HTML5 drop exposes no absolute path outside Electron-style hosts; the
   * bare file name is the fallback there. Desktop drops carry real paths
   * through the host bridge below.
   */
  const droppedFilePath = (file: File): string => {
    const path = (file as File & { readonly path?: unknown }).path;
    return typeof path === 'string' && path !== '' ? path : file.name;
  };

  /**
   * Insert dropped file paths at the caret as one undoable edit (an active
   * selection is replaced, matching native text drops). A drop position
   * cannot resolve to a text offset inside a textarea, so the live selection
   * is always the landing spot.
   */
  const insertDroppedFilePaths = (paths: readonly string[]) => {
    if (disabled) return;
    const node = textareaRef.current;
    const selection =
      node !== null
        ? { start: node.selectionStart, end: node.selectionEnd }
        : { start: lastCursorRef.current, end: lastCursorRef.current };
    const currentText = liveTextRef.current;
    const next = insertDroppedPaths(currentText, selection, paths);
    if (next.text === currentText) return;
    pushUndoSnapshot({ text: currentText, cursor: lastCursorRef.current });
    historyIndexRef.current = null;
    applyTextChange(next.text, next.cursor);
  };

  // The native bridge binds once per host while the inserter closes over a
  // fresh `text` every render — the ref keeps the delivered callback current.
  const insertNativeDrop = (paths: readonly string[]) => {
    if (!(queueEditing || messageEditing) || host.readDroppedFiles === undefined) {
      insertDroppedFilePaths(paths);
      return;
    }
    void host.readDroppedFiles(paths).then((result) => {
      if (!ownsAttachmentResult() || disabledRef.current) return;
      addFiles(result.media);
      insertDroppedFilePaths(result.paths);
    }).catch((error: unknown) => {
      if (ownsAttachmentResult()) setAttachmentError(errorText(locale, error));
    });
  };
  const insertDroppedFilePathsRef = useRef(insertNativeDrop);
  insertDroppedFilePathsRef.current = insertNativeDrop;

  // Electron's preload emits `host.onFileDrop` synchronously during `window`
  // capture on the same DOM `drop` event that then bubbles to `[data-composer-card]`
  // and `ConversationShell`. Suppress the HTML5 `dropFiles` fallback for that
  // event while letting `onDrop` reset drag-highlight state and prevent navigation.
  const nativeDropHandledRef = useRef(false);
  const nativeDropHandledSeqRef = useRef(0);

  /** The card's drop path; the seated composer also gets the column's drops. */
  const dropFiles = (files: readonly File[]) => {
    if (nativeDropHandledRef.current || disabled || files.length === 0) return;
    const images = queueEditing || messageEditing ? files.filter((file) => ACCEPTED_IMAGE_MIMES.includes(file.type)) : [];
    if (images.length > 0) addFiles(readyAttachmentFiles(images));
    insertDroppedFilePaths(files.filter((file) => !images.includes(file)).map(droppedFilePath));
  };
  const dropFilesRef = useRef(dropFiles);
  dropFilesRef.current = dropFiles;
  // Non-null only when the shell seats this composer: a file released
  // anywhere on the conversation column lands here, and the card shows its
  // drop state for the whole drag.
  const seatFileDrop = useSeatFileDrop();
  const seatFileDropRef = useRef(seatFileDrop);
  seatFileDropRef.current = seatFileDrop;
  const registerSeatDrop = seatFileDrop?.registerDrop;
  useEffect(() => {
    if (registerSeatDrop === undefined) return;
    return registerSeatDrop((files) => { dropFilesRef.current(files); });
  }, [registerSeatDrop]);
  const dropHighlight = dragActive || seatFileDrop?.dragActive === true;

  // Desktop file drops: Tauri intercepts HTML5 drag-and-drop, so real drops
  // arrive through the host bridge carrying absolute paths. A drop on the
  // card inserts; the seated composer also takes one anywhere else on its
  // conversation column, unless another editor there (an inline message
  // edit) is under it. Drops outside the column stay inert.
  const cardRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (host.onFileDrop === undefined) return;
    return host.onFileDrop((drop) => {
      const card = cardRef.current;
      if (card === null || drop.paths.length === 0) return;
      if (drop.position !== undefined) {
        const { x, y } = drop.position;
        const contains = (rect: DOMRect) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
        if (!contains(card.getBoundingClientRect())) {
          const column = seatFileDropRef.current?.column ?? null;
          if (column === null || !contains(column.getBoundingClientRect())) return;
          const under = typeof document.elementFromPoint === 'function'
            ? document.elementFromPoint(x, y)?.closest('[data-composer-card]')
            : null;
          if (under !== null && under !== undefined && under !== card) return;
        }
      }
      const seq = ++nativeDropHandledSeqRef.current;
      nativeDropHandledRef.current = true;
      queueMicrotask(() => {
        if (nativeDropHandledSeqRef.current === seq) {
          nativeDropHandledRef.current = false;
        }
      });
      insertDroppedFilePathsRef.current(drop.paths);
    });
  }, [host]);

  const submitWithSlashItems = (items: readonly SlashItem[], catalogAvailable: boolean, draftText = liveTextRef.current) => {
    const trimmed = draftText.trim();
    const classified = classifySlashSubmission(items, trimmed);
    const inlineMatches = skillActivationEnabled
      ? extractSlashSkillTokens(items, trimmed, { includeLeading: false }).activations
      : [];
    const allMatches = skillActivationEnabled
      ? extractSlashSkillTokens(items, trimmed, { includeLeading: true }).activations
      : [];
    if (classified !== null) {
      if (classified.kind === 'unknown' || classified.kind === 'disabled') {
        if (catalogAvailable || classified.kind === 'disabled') {
          setSlashConfirm({
            name: classified.kind === 'unknown' ? classified.name : classified.item.name,
            reason: classified.kind,
          });
          return;
        }
        const builtin = parseSlashDraft(trimmed);
        if (!skillCatalogReady && builtin?.query.toLowerCase() === 'kiki-ops' && onActivateSkill !== undefined) {
          activateSkill('kiki-ops', builtin.args);
          return;
        }
      } else {
        if (classified.item.kind === 'skill' && skillActivationEnabled) {
          if (inlineMatches.length === 0) {
            activateSkill(classified.item.skill?.name ?? classified.item.name, classified.args);
            return;
          }
          const skillsPayload: PromptSkillActivation[] = allMatches.map((match) => ({ name: match.skillName }));
          sendPrompt(
            trimmed,
            runMode === 'goal'
              ? { goalObjective: goalObjective !== '' ? goalObjective : trimmed, skills: skillsPayload }
              : { skills: skillsPayload },
          );
          setLocalGoalArmed(false);
          return;
        }
        if (classified.item.kind === 'plugin') {
          recordSubmission(true);
          runPluginCommand(classified.item, classified.args);
          return;
        }
        if (classified.item.kind === 'action' && classified.item.action !== undefined) {
          // `/goal <text>` sends immediately with the args as `goal_objective`.
          // A bare `/goal` arms the next message when goal mode is available.
          if (classified.item.action === 'goal' && classified.args !== '') {
            const goalSkills = skillActivationEnabled
              ? extractSlashSkillTokens(items, classified.args, { includeLeading: true }).activations.map((match) => ({ name: match.skillName }))
              : [];
            sendPrompt(classified.args, {
              goalObjective: classified.args,
              goalReplace: true,
              skills: goalSkills.length > 0 ? goalSkills : undefined,
            });
            return;
          }
          // `/btw <question>` goes to a side agent; the main turn never sees it.
          if (classified.item.action === 'btw' && classified.args !== '' && onSideQuestion !== undefined) {
            recordSubmission(true);
            clearDraftLocally();
            onSideQuestion(classified.args);
            return;
          }
          if (classified.item.action === 'branch' && classified.args !== '' && onOpenBranch !== undefined) {
            recordSubmission(true);
            clearDraftLocally();
            onOpenBranch(classified.args);
            return;
          }
          // Prose after a client shortcut (`/plan do it`) is a message, not a
          // command — only a bare action token runs the shortcut.
          if (classified.args === '') {
            clearDraftLocally();
            runAction(classified.item.action);
            return;
          }
        }
      }
    }
    const inlineSkills: PromptSkillActivation[] | undefined = inlineMatches.length > 0
      ? inlineMatches.map((match) => ({ name: match.skillName }))
      : undefined;
    // Goal mode: the message itself becomes the objective unless the draft
    // carries an explicit one.
    sendPrompt(
      trimmed,
      runMode === 'goal'
        ? { goalObjective: goalObjective !== '' ? goalObjective : trimmed, skills: inlineSkills }
        : inlineSkills !== undefined
          ? { skills: inlineSkills }
          : undefined,
    );
    setLocalGoalArmed(false);
  };

  /** `now`: join the running turn instead of queueing behind it (plain prompts only). */
  const send = (now = false, timing?: DeferredAppendTiming) => {
    cancelDraftSyncTimer();
    if (slashCatalogPendingRef.current || composingRef.current) return;
    const currentText = readAuthoritativeLiveText();
    liveTextRef.current = currentText;
    lastCommittedRef.current = currentText;
    const liveHasContent =
      currentText.trim() !== '' ||
      attachments.length > 0 ||
      (annotations !== undefined && annotations.length > 0) ||
      quoteItems.length > 0;
    const canSendLive = queueEditing || messageEditing
      ? liveHasContent && !disabled && !sendDisabled && !turnInFlight && !pendingAttachments
      : liveHasContent && !disabled && !sendDisabled && !selectionBlocked && !pendingAttachments && !ssh.pending && !turnInFlight && !slashCatalogPending;
    if (!canSendLive) return;
    if (currentText !== localText) setLocalText(currentText);
    if (currentText !== lastEmittedRef.current) emitChange(currentText);
    sendNowRef.current = now && onSendNow !== undefined;
    sendTimingRef.current = timing;
    // Queue-edit mode: the draft IS a queued message's text. Confirming hands
    // it to the queue round-trip (in-place replace at the original slot) —
    // never to command classification, skill activation, or a fresh send.
    if (queueEditing || messageEditing) {
      setMenu(null);
      const edited = prepareThreadRefContext(currentText.trim(), threadRefDirectory.info, roomRefInfoOf);
      runAgentTurn(async () => {
        if (queueEditing) await onQueueEditConfirm?.(edited.text, attachments, edited.presentation);
        else await onSend(edited.text, attachments, { presentation: edited.presentation });
      });
      return;
    }
    const trimmed = currentText.trim();
    const localSlash = classifySlashSubmission(slashItems, trimmed);
    if (!isMain && localSlash?.kind === 'unknown' && MAIN_ONLY_COMMANDS.has(localSlash.name.toLowerCase())) {
      setMenu(null);
      setAttachmentError(locale === 'zh' ? `请在主线使用 /${localSlash.name}` : `Use /${localSlash.name} in the main conversation.`);
      return;
    }
    // A highlighted suggestion can own Enter only after checking the typed command.
    if (menu !== null && menu.kind === 'mention' && mentionLoading) {
      const row = mentionRows[Math.min(activeIndex, mentionRows.length - 1)];
      if (row !== undefined && row.kind === 'agent' && row.candidate.available) {
        acceptMentionRow(row);
      }
      return;
    }
    if (menu !== null && menuRowCount > 0) {
      if (menu.kind === 'slash') {
        const item = filteredSlashItems[Math.min(activeIndex, filteredSlashItems.length - 1)];
        if (item !== undefined) acceptSlashItem(item);
      } else {
        const row = mentionRows[Math.min(activeIndex, mentionRows.length - 1)];
        if (row !== undefined) acceptMentionRow(row);
      }
      return;
    }
    setMenu(null);
    const needsColdCatalog = (
      (localSlash !== null && localSlash.kind !== 'resolved') ||
      (skillActivationEnabled && hasInlineSlashCandidate(trimmed))
    ) && skillCatalogReady && !skillsQuery.isSuccess;
    if (needsColdCatalog) {
      const owner = sendOwnerKey(sessionId);
      const generation = slashGenerationRef.current + 1;
      slashGenerationRef.current = generation;
      slashFlightsRef.current.set(owner, generation);
      slashCatalogPendingRef.current = true;
      setSlashCatalogPending(true);
      void refetchSkills({ cancelRefetch: false }).then((result) => {
        if (!composerAliveRef.current || slashFlightsRef.current.get(owner) !== generation) return;
        slashFlightsRef.current.delete(owner);
        if (sendOwnerKey(sessionIdRef.current) !== owner) return;
        slashCatalogPendingRef.current = false;
        setSlashCatalogPending(false);
        const current = currentSlashDraftRef.current;
        if (readAuthoritativeLiveText() !== currentText || current.skillScope !== skillScope) return;
        if (result.data === undefined) {
          setAttachmentError(t('composer.slash.submitCatalogFailed'));
          submitWithSlashItems(slashItems, true, currentText);
          return;
        }
        setAttachmentError((previous) => previous === t('composer.slash.submitCatalogFailed') ? null : previous);
        submitWithSlashItems(availableSlashItems(result.data.skills), true, currentText);
      });
      return;
    }
    submitWithSlashItems(slashItems, skillsQuery.isSuccess, currentText);
  };

  /**
   * Send-intent latch, owned by the session (or `/new` draft) that started
   * it. The map updates synchronously, so a second Enter in that same session
   * does not call `onSend` again. Switching away does not give the entry to
   * the next session, and switching back while the promise is open keeps this
   * session disabled. `busy` is the running turn, not this latch. The entry
   * is removed when its own promise settles — failure included — and only
   * when the generation still matches, so an older settle cannot release a
   * newer submit. The visible button updates only when that owner is the one
   * on screen. `canSend` reads the state twin.
   */
  const runAgentTurn = (turn: (flight: SendFlight) => Promise<void>) => {
    const owner = sendOwnerKey(sessionId);
    if (sendFlightsRef.current.has(owner)) return;
    const generation = sendGenerationRef.current + 1;
    sendGenerationRef.current = generation;
    const flight: SendFlight = { owner, generation };
    sendFlightsRef.current.set(owner, generation);
    turnInFlightRef.current = true;
    setTurnInFlight(true);
    void turn(flight)
      .catch((error: unknown) => {
        if (!submissionVisible(flight)) return;
        setAttachmentError(errorText(locale, error));
      })
      .finally(() => {
        if (!composerAliveRef.current || sendFlightsRef.current.get(flight.owner) !== flight.generation) return;
        sendFlightsRef.current.delete(flight.owner);
        if (sendOwnerKey(sessionIdRef.current) !== flight.owner) return;
        turnInFlightRef.current = false;
        setTurnInFlight(false);
      });
  };

  const sendPrompt = (
    content: string,
    options?: {
      readonly goalObjective?: string;
      readonly goalReplace?: boolean;
      readonly skills?: readonly PromptSkillActivation[];
    },
  ) => {
    // Keep the two-argument call shape for plain sends: existing callers and
    // test spies assert on exactly (text, attachments).
    const now = sendNowRef.current;
    sendNowRef.current = false;
    const timing = sendTimingRef.current;
    sendTimingRef.current = undefined;
    // The caret the send leaves behind is not the user's choice to keep
    // typing: a decision arriving after this send may take the card over.
    setInputFocused(false);
    // Linked threads ride along as a trailing <thread_refs> context block the
    // model reads; the transcript strips it back off and shows chips.
    const withContext = (prepared: string) => prepareThreadRefContext(
      prepared,
      threadRefDirectory.info,
      roomRefInfoOf,
    );
    // Hosts joined to a live session live on the server's session host list and
    // ride no message, so a send in a session carries exactly the draft's own
    // attachments. On /new there is no session yet: the preselected hosts ride
    // the create request, which joins them BEFORE the first prompt; the draft's
    // own send path splits them back out, so they never reach the message.
    const sentAttachments = sessionId === undefined && ssh.snapshot.length > 0
      ? [...attachments, ...ssh.snapshot]
      : attachments;
    const deliver = (raw: string) => {
      const prepared = withContext(raw);
      if (now && options?.goalObjective === undefined && onSendNow !== undefined) {
        if (options?.skills !== undefined) {
          return onSendNow(prepared.text, sentAttachments, prepared.presentation, options.skills);
        }
        return prepared.presentation === undefined ? onSendNow(prepared.text, sentAttachments)
          : onSendNow(prepared.text, sentAttachments, prepared.presentation);
      }
      const merged = timing === undefined && prepared.presentation === undefined ? options
        : { ...options, appendTiming: timing, presentation: prepared.presentation };
      return merged === undefined
        ? onSend(prepared.text, sentAttachments)
        : onSend(prepared.text, sentAttachments, merged);
    };
    const submittedText = liveTextRef.current;
    if (!vscodeRuntime) {
      runAgentTurn(async (flight) => {
        recordSubmission(submissionVisible(flight), submittedText);
        await deliver(content);
      });
      return;
    }
    // `preparePrompt` yields before the captured handler runs. The handler is
    // the one from the session that started the send; it is not retargeted at
    // whoever is on screen, and it is not dropped here. Resident draft
    // mutations wait until this flight is still that visible generation.
    runAgentTurn(async (flight) => {
      const prepared = await vscodeHost.preparePrompt(content, vscodeConversationId, true);
      recordSubmission(submissionVisible(flight), submittedText);
      await deliver(prepared);
    });
  };

  const activateSkill = (name: string, args: string) => {
    const submittedText = liveTextRef.current;
    const sentAttachments = sessionId === undefined && ssh.snapshot.length > 0
      ? [...attachments, ...ssh.snapshot]
      : attachments;
    if (!vscodeRuntime) {
      runAgentTurn(async (flight) => {
        recordSubmission(submissionVisible(flight), submittedText);
        await onActivateSkill?.(name, args, sentAttachments, submittedText);
      });
      return;
    }
    runAgentTurn(async (flight) => {
      await vscodeHost.preparePrompt('', vscodeConversationId, false);
      recordSubmission(submissionVisible(flight), submittedText);
      await onActivateSkill?.(name, args, sentAttachments, submittedText);
    });
  };

  /** "Send anyway" from the typo guard: plain prompt, no command resolution. */
  const confirmSendPlain = () => {
    if (!canSend || composingRef.current) return;
    const currentText = readAuthoritativeLiveText();
    liveTextRef.current = currentText;
    lastCommittedRef.current = currentText;
    setSlashConfirm(null);
    setMenu(null);
    sendPrompt(currentText.trim());
  };

  // ---- send-timing menu (busy only) ----
  // While the agent is working, hovering the send button floats a small menu
  // above it: the plain send (its hint names the session's configured default
  // timing), send-now into the running turn, and the deferred queue timings.
  // Where a busy plain send already steers (`busySendsNow`), the menu leads
  // with Send now and offers all three deferred queue timings (`agent_idle`,
  // `subagents_done`, `tasks_done`). A pick fires ONCE — it never rewrites the
  // configured default. The menu stays closed while idle (every timing starts
  // immediately, so the choice would be noise) and in queue-edit mode (the
  // button is the edit's confirm).
  // Auto-scroll the context shelf to reveal newly added attachment tiles.
  const contextShelfRef = useRef<HTMLDivElement | null>(null);
  const prevAttachmentCountRef = useRef(payloadAttachments.length);
  useEffect(() => {
    const prevCount = prevAttachmentCountRef.current;
    prevAttachmentCountRef.current = payloadAttachments.length;
    if (payloadAttachments.length > prevCount) {
      const shelf = contextShelfRef.current;
      if (shelf !== null && shelf.scrollWidth > shelf.clientWidth) {
        shelf.scrollLeft = shelf.scrollWidth;
      }
    }
  }, [payloadAttachments.length]);

  const sendTimingRootRef = useRef<HTMLDivElement | null>(null);
  const sendTimingPanelRef = useRef<HTMLDivElement | null>(null);
  const sendButtonRef = useRef<HTMLButtonElement | null>(null);
  const sendTimingCaretRef = useRef<HTMLButtonElement | null>(null);
  const sendTimingTriggerRef = useRef<'send' | 'caret'>('send');
  const sendTimingMenuId = useId();
  const [sendTimingOpen, setSendTimingOpen] = useState(false);
  useEffect(() => subscribeFloatingGroup(COMPOSER_FLOATING_GROUP, 'composer-send-timing', () => {
    setSendTimingOpen(false);
  }), []);
  useEffect(() => {
    if (sendTimingOpen) notifyFloatingGroupOpen(COMPOSER_FLOATING_GROUP, 'composer-send-timing', sendTimingRootRef.current);
  }, [sendTimingOpen]);
  const sendTimingOpenTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sendTimingCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Where keyboard-opened focus lands once the menu renders. */
  const sendTimingFocusRef = useRef<'first' | 'last' | null>(null);
  const sendTimingAvailable =
    sendTimingDefault !== undefined && !queueEditing && !messageEditing && canSend && !takenOver;
  // A pending engine/profile switch cannot join the running turn (the active
  // turn cannot rebind), so "send now" silently degrades to an ordinary queue
  // entry. While one is pending, name the real result where the choice is
  // made: the timing menu omits the send-now row (same omission as an unwired
  // steer path), the button title says the message queues and carries the
  // switch, and the working-line hint is omitted too — its "sends now"
  // wording would promise what the key no longer does. The pending chip
  // beside it already names the switch, and the ⌘/Ctrl+Enter path itself
  // keeps working: it queues.
  const sendNowDegrades = executionPending || pendingRuntimeControls?.model !== undefined;

  const clearSendTimingTimers = () => {
    if (sendTimingOpenTimerRef.current !== null) {
      clearTimeout(sendTimingOpenTimerRef.current);
      sendTimingOpenTimerRef.current = null;
    }
    if (sendTimingCloseTimerRef.current !== null) {
      clearTimeout(sendTimingCloseTimerRef.current);
      sendTimingCloseTimerRef.current = null;
    }
  };
  const closeSendTiming = (refocus = false) => {
    clearSendTimingTimers();
    setSendTimingOpen(false);
    if (refocus) {
      const trigger = sendTimingTriggerRef.current === 'caret' ? sendTimingCaretRef.current : sendButtonRef.current;
      (trigger ?? sendButtonRef.current)?.focus();
    }
  };
  const cancelPendingSendTimingOpen = () => {
    if (sendTimingOpenTimerRef.current !== null) {
      clearTimeout(sendTimingOpenTimerRef.current);
      sendTimingOpenTimerRef.current = null;
    }
  };
  // Hover intent: a short delay keeps a sweep across the button from flashing
  // the menu; a slightly longer leave grace bridges the gap into the panel.
  const openSendTimingOnHover = () => {
    if (!sendTimingAvailable) return;
    if (sendTimingCloseTimerRef.current !== null) {
      clearTimeout(sendTimingCloseTimerRef.current);
      sendTimingCloseTimerRef.current = null;
    }
    if (sendTimingOpen) return;
    sendTimingOpenTimerRef.current ??= setTimeout(() => {
      sendTimingOpenTimerRef.current = null;
      setSendTimingOpen(true);
    }, 180);
  };
  const closeSendTimingOnLeave = () => {
    if (sendTimingOpenTimerRef.current !== null) {
      clearTimeout(sendTimingOpenTimerRef.current);
      sendTimingOpenTimerRef.current = null;
    }
    if (!sendTimingOpen) return;
    // Focus inside the root means a keyboard user owns the menu; the pointer
    // leaving must not strand that focus by closing under it.
    if (
      sendTimingRootRef.current?.contains(document.activeElement) === true
      || sendTimingPanelRef.current?.contains(document.activeElement) === true
    ) return;
    sendTimingCloseTimerRef.current = setTimeout(() => {
      sendTimingCloseTimerRef.current = null;
      setSendTimingOpen(false);
    }, 250);
  };
  const onSendTimingBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (!sendTimingOpen) return;
    const next = event.relatedTarget;
    if (
      next instanceof Node
      && (sendTimingRootRef.current?.contains(next) === true || sendTimingPanelRef.current?.contains(next) === true)
    ) return;
    setSendTimingOpen(false);
  };
  // The menu-button key contract: ↑/↓ on the resting send button opens the
  // menu and lands on the first/last row; once open, usePopover's handler on
  // the root walks rows and Escape refocuses the button.
  const onSendTimingButtonKeyDown = (event: KeyboardEvent<HTMLButtonElement>, source: 'send' | 'caret' = 'send') => {
    if (!sendTimingAvailable || sendTimingOpen) return;
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    sendTimingTriggerRef.current = source;
    sendTimingFocusRef.current = event.key === 'ArrowUp' ? 'last' : 'first';
    setSendTimingOpen(true);
  };
  const sendTimingKeys = usePopover(sendTimingOpen, closeSendTiming, sendTimingRootRef, 'composer-send-timing', sendTimingPanelRef);
  useEffect(() => {
    if (sendTimingAvailable || !sendTimingOpen) return;
    clearSendTimingTimers();
    setSendTimingOpen(false);
  }, [sendTimingAvailable, sendTimingOpen]);
  const focusSendTimingPanel = useCallback((panel: HTMLElement | null) => {
    if (panel === null || sendTimingFocusRef.current === null) return;
    const rows = [...panel.querySelectorAll<HTMLElement>('[data-menu-row]:not(:disabled)')];
    if (rows.length === 0) return;
    const target = sendTimingFocusRef.current === 'last' ? rows.at(-1) : rows[0];
    sendTimingFocusRef.current = null;
    target?.focus();
  }, []);
  const attachSendTimingPanelRef = useCallback((node: HTMLDivElement | null) => {
    sendTimingPanelRef.current = node;
    if (node !== null) focusSendTimingPanel(node);
  }, [focusSendTimingPanel]);
  useEffect(() => {
    if (!sendTimingOpen || sendTimingFocusRef.current === null) return;
    focusSendTimingPanel(sendTimingPanelRef.current);
  }, [sendTimingOpen, focusSendTimingPanel]);
  useEffect(() => clearSendTimingTimers, []);

  /** Recompute the trigger-driven menu after any text/caret change. */
  const refreshMenu = (nextText: string, cursor: number) => {
    if (composingRef.current) return;
    const currentMenu = menuRef.current;
    if (
      currentMenu === null &&
      dismissedTriggerRef.current === null &&
      !nextText.includes('/') &&
      !nextText.includes('@')
    ) {
      return;
    }
    const dismissed = dismissedTriggerRef.current;
    const slashTrigger = parseSlashTrigger(nextText, cursor);
    if (slashTrigger !== null) {
      if (
        dismissed !== null &&
        dismissed.kind === 'slash' &&
        dismissed.start === slashTrigger.start &&
        dismissed.query === slashTrigger.query
      ) {
        if (currentMenu !== null) setMenu(null);
        return;
      }
      dismissedTriggerRef.current = null;
      if (
        currentMenu === null ||
        currentMenu.kind !== 'slash' ||
        currentMenu.start !== slashTrigger.start ||
        currentMenu.end !== slashTrigger.end ||
        currentMenu.query !== slashTrigger.query ||
        currentMenu.inline !== slashTrigger.inline
      ) {
        setMenu({ kind: 'slash', ...slashTrigger });
      }
      return;
    }
    if (fsSearch !== undefined) {
      const trigger = parseMentionTrigger(nextText, cursor);
      if (trigger !== null) {
        if (
          dismissed !== null &&
          dismissed.kind === 'mention' &&
          dismissed.start === trigger.start &&
          dismissed.query === trigger.query
        ) {
          if (currentMenu !== null) setMenu(null);
          return;
        }
        dismissedTriggerRef.current = null;
        if (
          currentMenu === null ||
          currentMenu.kind !== 'mention' ||
          currentMenu.start !== trigger.start ||
          currentMenu.query !== trigger.query
        ) {
          setMenu({ kind: 'mention', start: trigger.start, query: trigger.query });
        }
        return;
      }
    }
    dismissedTriggerRef.current = null;
    if (currentMenu !== null) setMenu(null);
  };

  const onKeyDown = (event: globalThis.KeyboardEvent) => {
    // IME composition owns every key while it is open — Enter/Tab/arrows/
    // Escape all belong to the candidate window. Intercepting them (the menu
    // branches below used to run first) eats the commit key and leaves the
    // half-committed text stranded. keyCode 229 covers engines that skip the
    // isComposing flag on keydown.
    if (composingRef.current || event.isComposing || event.keyCode === 229) return;
    // A thread or agent link deletes as one token: Backspace/Delete touching
    // it (or a selection overlapping it) takes the whole link.
    if ((event.key === 'Backspace' || event.key === 'Delete') && !event.altKey) {
      const node = textareaRef.current;
      if (node === null) return;
      const currentText = liveTextRef.current;
      if (hasConversationRefCandidate(currentText)) {
        const range = threadRefDeletionRange(currentText, node.selectionStart, node.selectionEnd, event.key);
        if (range !== null) {
          event.preventDefault();
          pushUndoSnapshot({ text: currentText, cursor: node.selectionStart });
          historyIndexRef.current = null;
          const next = removeThreadRef(currentText, range);
          applyTextChange(next.text, next.cursor);
          refreshMenu(next.text, next.cursor);
          return;
        }
      }
      if (currentText.includes('kiki://agents/')) {
        const agentRange = agentRefDeletionRange(currentText, node.selectionStart, node.selectionEnd, event.key);
        if (agentRange !== null) {
          event.preventDefault();
          pushUndoSnapshot({ text: currentText, cursor: node.selectionStart });
          historyIndexRef.current = null;
          const next = removeAgentRef(currentText, agentRange);
          applyTextChange(next.text, next.cursor);
          refreshMenu(next.text, next.cursor);
          return;
        }
      }
    }
    if (menu !== null && menuRowCount > 0) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        setActiveIndex((index) => {
          for (let step = 1; step <= menuRowCount; step += 1) {
            const candidate = ((index + delta * step) % menuRowCount + menuRowCount) % menuRowCount;
            if (!isMenuRowDisabled(candidate)) return candidate;
          }
          return Math.min(Math.max(index, 0), menuRowCount - 1);
        });
        return;
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        if (menu.kind === 'slash') {
          const item = filteredSlashItems[Math.min(activeIndex, filteredSlashItems.length - 1)];
          if (item !== undefined) acceptSlashItem(item);
        } else {
          const row = mentionRows[Math.min(activeIndex, mentionRows.length - 1)];
          if (row !== undefined) acceptMentionRow(row);
        }
        return;
      }
    }
    if (event.key === 'Escape' && menu !== null) {
      event.preventDefault();
      dismissedTriggerRef.current = { kind: menu.kind, start: menu.start, query: menu.query };
      setMenu(null);
      return;
    }
    if (event.key === 'Escape' && exitHistoryRecall()) {
      event.preventDefault();
      return;
    }
    // Queue-edit mode: Escape hands the pre-edit draft back (one Esc per
    // layer — an open menu or history browse above eats its own first).
    if (event.key === 'Escape' && (queueEditing || messageEditing)) {
      event.preventDefault();
      if (!turnInFlight) cancelQueueOrMessageEdit();
      return;
    }
    // The Mode menu and composer-local undo/redo (the controlled value defeats
    // the native textarea undo stack, so these walk our snapshot lane) use
    // the saved chords: ⌘/Ctrl+Shift+M and ⌘/Ctrl+Z / ⌘/Ctrl+Shift+Z by default.
    const chordEvent = {
      key: event.key, ctrlKey: event.ctrlKey, metaKey: event.metaKey, shiftKey: event.shiftKey,
      altKey: event.altKey, isComposing: event.isComposing, target: event.target,
    };
    if ((isMain || branchWritable) && matchesShortcutAction(chordEvent, 'composer-mode')) {
      event.preventDefault();
      if (branchWritable) changeRunMode(planMode ? 'normal' : 'plan');
      else setAddView('mode');
      return;
    }
    if (matchesShortcutAction(chordEvent, 'composer-redo')) {
      event.preventDefault();
      redoEdit();
      return;
    }
    if (matchesShortcutAction(chordEvent, 'composer-undo')) {
      event.preventDefault();
      undoEdit();
      return;
    }
    // Highlighted slash/mention candidate owns plain Enter before edit submit (E20).
    if ((queueEditing || messageEditing) && menu !== null && menuRowCount > 0 && event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      if (menu.kind === 'mention' && mentionLoading) {
        const row = mentionRows[Math.min(activeIndex, mentionRows.length - 1)];
        if (row !== undefined && row.kind === 'agent' && row.candidate.available) {
          acceptMentionRow(row);
        }
      } else if (menu.kind === 'slash') {
        const item = filteredSlashItems[Math.min(activeIndex, filteredSlashItems.length - 1)];
        if (item !== undefined) acceptSlashItem(item);
      } else {
        const row = mentionRows[Math.min(activeIndex, mentionRows.length - 1)];
        if (row !== undefined) acceptMentionRow(row);
      }
      return;
    }
    if (messageEditing) {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.shiftKey) {
        event.preventDefault();
        send();
      }
      return;
    }
    // History recall lives strictly below the menu branches: an open slash or
    // mention menu keeps owning ↑/↓ exactly as before.
    if (
      (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
      menu === null &&
      !event.shiftKey &&
      !event.ctrlKey && !event.metaKey && !event.altKey &&
      recallHistory(event.key === 'ArrowUp' ? -1 : 1)
    ) {
      event.preventDefault();
      return;
    }
    // An open menu always owns plain Enter (accept the row), even when the
    // send shortcut is ⌘/Ctrl+Enter.
    if (menu !== null && menuRowCount > 0 && event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      send();
      return;
    }
    // Enter semantics come from Settings (composerEnterAction): the default
    // sends with Enter (queued while busy) and sends into the running turn
    // with ⌘/Ctrl+Enter; the alternative keeps Enter as a new line.
    const enterAction = composerEnterAction(
      {
        key: event.key,
        shiftKey: event.shiftKey,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        isComposing: event.isComposing,
        keyCode: event.keyCode,
      },
      sendShortcut,
    );
    if (phoneMode && enterAction === 'send') {
      // A phone software keyboard's Enter is the newline key; only ⌘/Ctrl+Enter
      // (a hardware keyboard) still sends from the keyboard.
      return;
    }
    if (enterAction === 'send' || enterAction === 'send-now') {
      event.preventDefault();
      send(enterAction === 'send-now' && busy);
    }
  };

  const activeBindingSetting = bindingSetting?.state === 'failed' ? undefined : bindingSetting;
  const activeAlias = useMemo(() => {
    if (externalExecution || aliases.length === 0) return undefined;
    const candidate = activeBindingSetting?.model ?? normalizedModel;
    if (candidate !== undefined) {
      const hit = aliases.find((alias) => alias.name === candidate);
      if (hit !== undefined) return hit;
      if (resolveCatalogModel(models, candidate) !== undefined) return undefined;
    }
    if (modelBinding?.kind === 'alias') {
      return aliases.find((alias) => alias.name === modelBinding.ref);
    }
    if (validatingModel !== undefined) {
      return aliases.find((alias) => alias.name === validatingModel);
    }
    return undefined;
  }, [externalExecution, aliases, activeBindingSetting?.model, normalizedModel, models, modelBinding, validatingModel]);
  const activeAliasPrimaryTarget = activeAlias === undefined
    ? undefined
    : (activeAlias.targets.find((target) => target.model === activeAlias.primary_model) ?? activeAlias.targets[0]);
  const effectiveModel = activeBindingSetting?.model ?? validatingModel;
  const statusModel = activeAliasPrimaryTarget !== undefined
    ? resolveCatalogModel(models, activeAliasPrimaryTarget.model)
    : activeBindingSetting === undefined
      ? selectedModel
      : resolveCatalogModel(models, activeBindingSetting.model);
  const statusEffort = activeBindingSetting?.thinking === null ? statusModel?.default_effort : activeBindingSetting?.thinking ?? effort;
  // The status line names the model by its catalog display name (or `alias → primary`
  // when following a virtual model alias).
  const aliasPrimaryShort = activeAliasPrimaryTarget !== undefined
    ? (activeAliasPrimaryTarget.display_name ?? statusModel?.display_name ?? stripModelProviderPrefix(activeAliasPrimaryTarget.model))
    : undefined;
  const modelShortLabel =
    activeAlias !== undefined
      ? (aliasPrimaryShort !== undefined && aliasPrimaryShort !== '' ? `${activeAlias.name} → ${aliasPrimaryShort}` : activeAlias.name)
      : statusModel?.display_name ??
        (externalExecution ? effectiveModel : stripModelProviderPrefix(effectiveModel));
  // The queued switch names its target the same way the picker does.
  const pendingSwitchChange = pendingModelSwitch === undefined ? undefined : pendingModelSwitchChange({
    ...pendingModelSwitch,
    from: pendingModelSwitch.from === undefined ? undefined : resolveCatalogModel(models, pendingModelSwitch.from)?.id ?? pendingModelSwitch.from,
    to: resolveCatalogModel(models, pendingModelSwitch.to)?.id ?? pendingModelSwitch.to,
  });
  const pendingSwitchEffort = pendingModelSwitch?.targetThinking === null
    ? t('composer.execution.defaultEffort') : pendingModelSwitch?.targetThinking;
  const pendingSwitchLabel = pendingModelSwitch === undefined ? undefined
    : pendingSwitchChange === 'effort' ? pendingSwitchEffort
      : resolveCatalogModel(models, pendingModelSwitch.to)?.display_name ?? pendingModelSwitch.to;
  const pendingSwitchPrefix = pendingSwitchChange === 'model' ? 'modelSwitch.pendingChipPrefix'
    : `modelSwitch.pendingChipPrefix.${pendingSwitchChange}` as I18nKey;
  const pendingSwitchLine = pendingSwitchChange === 'model' ? 'modelSwitch.pendingLine'
    : `modelSwitch.pendingLine.${pendingSwitchChange}` as I18nKey;
  const pendingRuntimeControlParts = pendingRuntimeControls === undefined ? [] : [
    pendingRuntimeControls.profile,
    pendingRuntimeControls.model === undefined ? undefined : resolveCatalogModel(models, pendingRuntimeControls.model)?.display_name ?? pendingRuntimeControls.model,
    pendingRuntimeControls.thinking,
  ].filter((value): value is string => value !== undefined && value !== '');

  // Focus continuity across a busy flip: becoming `disabled` force-blurs the
  // textarea (platform behavior), which used to be invisible because the
  // composer remounted on route changes anyway. With the resident shell seat
  // the node survives — so a blur CAUSED by the disable (element already
  // disabled at blur time) arms a one-shot refocus when the composer
  // re-enables. The focusin that lands on the document is that platform
  // fallback, so it does not cancel the arm; a focusin on any other control
  // does. A deliberate click-away while enabled never arms it, and a cold
  // session open (never focused) has nothing to restore.
  //
  // The arming listener is NATIVE: Chromium fires `blur` but not `focusout`
  // when disabling a focused element, and React's onBlur is focusout-based —
  // it never sees this blur (verified via .tmp/focus-probe.mjs).
  const refocusOnEnableRef = useRef(false);
  useEffect(() => {
    const textarea = textareaRef.current;
    if (textarea === null) return;
    const armOnDisableBlur = () => {
      if (textarea.disabled) refocusOnEnableRef.current = true;
    };
    const cancelOnFocusElsewhere = (event: globalThis.FocusEvent) => {
      const target = event.target;
      if (target === textareaRef.current?.element || target === document.body || target === document.documentElement) return;
      refocusOnEnableRef.current = false;
    };
    textarea.element.addEventListener('blur', armOnDisableBlur);
    document.addEventListener('focusin', cancelOnFocusElsewhere);
    return () => {
      textarea.element.removeEventListener('blur', armOnDisableBlur);
      document.removeEventListener('focusin', cancelOnFocusElsewhere);
    };
  }, []);
  useEffect(() => {
    if (disabled) {
      if (inputFocusedRef.current) {
        if (!messageEditing) refocusOnEnableRef.current = true;
        inputFocusedRef.current = false;
        setInputFocused(false);
      }
      return;
    }
    if (!refocusOnEnableRef.current) return;
    refocusOnEnableRef.current = false;
    if (!messageEditing && document.activeElement === document.body) {
      textareaRef.current?.focus({ preventScroll: true });
    }
  }, [disabled, messageEditing]);

  const runContextRebuild = () => {
    if (onRebuildContext === undefined || contextRebuildBusy) return;
    setContextRebuildBusy(true);
    void onRebuildContext()
      .then((result) => {
        if (rebuildOwnerRef.current !== rebuildOwner) return;
        if (result.queued === true) {
          pushToast({ tone: 'info', text: t('profile.rebuildQueued') });
          return;
        }
        pushToast({
          tone: 'success',
          text: t(result.changed ? 'profile.rebuildDoneChanged' : 'profile.rebuildDoneUnchanged'),
        });
      })
      .catch((error: unknown) => {
        if (rebuildOwnerRef.current !== rebuildOwner) return;
        pushToast({
          tone: 'error',
          text: t('profile.rebuildFailed', {
            detail: error instanceof Error ? error.message : String(error),
          }),
        });
      })
      .finally(() => {
        if (rebuildOwnerRef.current !== rebuildOwner) return;
        setContextRebuildBusy(false);
      });
  };

  const runModeControls: RunModeControls = {
    runMode,
    onChangeRunMode: changeRunMode,
    goalAvailable: onChangeGoalMode !== undefined || onChangeGoalObjective !== undefined,
    planGateFree: planGate === undefined || onChangePlanGate === undefined ? undefined : planGate === 'free',
    onChangePlanGateFree: onChangePlanGate === undefined ? undefined : (free) => { onChangePlanGate(free ? 'free' : 'gated'); },
    permissionMode,
    goalObjective: onChangeGoalObjective !== undefined ? goalObjective : undefined,
    onChangeGoalObjective,
  };

  // A picked persona rides the chip (personaPick.value) on /new and eligible
  // live main sessions; the panel behind it offers both execution profiles and
  // direct persona selection.
  const pickedPersona = personaPick?.value;

  const contextRatio = contextUsage !== undefined && contextUsage.used !== undefined && contextUsage.limit > 0
    ? contextUsage.used / contextUsage.limit
    : 0;
  const keepContextOnNarrow = contextUsage !== undefined && (
    contextRatio >= 0.6 || (compactAvailability !== undefined && compactAvailability.available === false && compactAvailability.reason !== undefined)
  );
  const toolbarCrowded = (busy && canSend && !queueEditing && !messageEditing && onAbort !== undefined)
    || (keepContextOnNarrow && runMode !== 'normal');

  // The status line under the input: ordered segments, each a quiet trigger
  // for its own picker. Order and grouping live only in this list.
  const statusSegments: { key: string; node: ReactNode }[] = [];
  if (isMain || branchWritable) {
    const chip = (
      <RunModeChip
        runMode={runMode}
        compact={toolbarCrowded}
        onOpen={() => { setAddView('mode'); }}
        onClear={() => { changeRunMode('normal'); }}
      />
    );
    if (runMode !== 'normal') statusSegments.push({ key: 'run-mode', node: chip });
  }
  if (onChangeExecution !== undefined && execution !== undefined) {
    const profileSegmentNode = (
      <ComposerPanelOrigin className="flex min-w-0 max-w-full items-center [&>div]:min-w-0">
        <ProfileSelect
          choice={execution}
          pending={executionPending || pendingRuntimeControls !== undefined}
          busy={busy}
          disabled={!isMain && disabled}
          onChange={(next) => {
            if (pickedPersona !== undefined && personaPick?.onSelectExecution !== undefined) {
              personaPick.onSelectExecution(next);
              return;
            }
            if (pickedPersona !== undefined) personaPick?.onChange(undefined);
            onChangeExecution(next);
          }}
          catalog={executorCatalog}
          profiles={agentProfilesQuery.data?.items ?? []}
          catalogMode={agentProfileCatalogMode}
          pickableProfile={isConversationProfile}
          nativeLabel={t('composer.agentDefaultName')}
          persona={pickedPersona === undefined ? undefined : {
            id: pickedPersona.id,
            name: pickedPersona.name,
            avatar: <PersonaAvatar persona={pickedPersona} size={20} decorative className="!rounded-full" />,
          }}
          onClearPersona={pickedPersona === undefined || personaPick?.allowInlineClear === false ? undefined : () => { personaPick?.onChange(undefined); }}
          onSelectPersona={personaPick === undefined ? undefined : (id) => {
            personaPick.onChange(id);
          }}
          onCancelPending={executionPending ? onCancelExecution : pendingRuntimeControls !== undefined ? onCancelRuntimeControls : undefined}
          boundExecution={boundExecution}
          onPicked={focusEditorAfterPick}
        />
      </ComposerPanelOrigin>
    );
    const executionSegmentNode = (
      <ComposerPanelOrigin className="flex min-w-0 max-w-full items-center [&>div]:min-w-0">
        <ExecutionSelect
          choice={execution}
          pending={executionPending || pendingRuntimeControls !== undefined}
          busy={busy}
          disabled={!isMain && disabled}
          onChange={(next) => {
            if (
              pickedPersona !== undefined
              && next.profile === undefined
              && next.profile_file === undefined
              && personaPick?.onSelectExecution !== undefined
            ) {
              personaPick.onSelectExecution(next);
              return;
            }
            if (next.profile === undefined && next.profile_file === undefined) {
              personaPick?.onChange(undefined);
            }
            onChangeExecution(next);
          }}
          catalog={executorCatalog}
          profiles={agentProfilesQuery.data?.items ?? []}
          nativeLabel={t('composer.agentDefaultName')}
          models={models}
          aliases={aliases}
          modelBinding={modelBinding}
          modelOptions={modelOptions}
          currentModel={activeBindingSetting?.model ?? (externalExecution ? validatingModel : normalizedModel)}
          effectiveModel={effectiveModel}
          defaultModel={validateFile ? selectionDefaultModel : (normalizedServerDefaultModel ?? normalizedDefaultModel)}
          boundModel={normalizedDefaultModel}
          modelShortLabel={modelShortLabel}
          modelSource={modelSource}
          currentEffort={statusEffort}
          efforts={externalExecution ? executorEfforts : modelThinkingEffortsForDisplay(statusModel?.support_efforts ?? efforts, statusModel !== undefined && catalogModelSupportsEffort(statusModel, 'off'))}
          onChangeModel={(next) => {
            if (externalExecution) return writeExecutorModel(next);
            const candidate = next ?? selectionDefaultModel ?? serverDefaultModel;
            const resolvedForProjection = aliases.find((alias) => alias.name === candidate)?.primary_model ?? candidate;
            const state = projectedProfileModelState(modelProjection, models, resolvedForProjection, modelSelectionPosition);
            if (state === 'blocked') {
              pushToast({ tone: 'error', text: t('selection.modelMenuBlocked', { source: modelRuleSource }) });
              return false;
            }
            return onChangeModel(next);
          }}
          onChangeEffort={onChangeEffort}
          executorResponse={executorModelResponse}
          modelThinkingLevels={executorModelThinkingLevels}
          executorRefreshBusy={executorRefreshCurrent && executorRefresh.isPending}
          executorRefreshFailed={executorRefreshCurrent && executorRefresh.isError}
          onRefreshExecutorModels={() => { executorRefresh.mutate({ id: executorId!, key: executorModelsKey }); }}
          domainNote={modelDomainState === 'warning' ? t('selection.modelMenuWarning', { source: modelRuleSource }) : undefined}
          openSignal={modelMenuSignal}
          onPicked={focusEditorAfterPick}
        />
      </ComposerPanelOrigin>
    );
    if (!phoneMode) {
      statusSegments.push({ key: 'profile', node: profileSegmentNode });
      statusSegments.push({ key: 'execution', node: executionSegmentNode });
    }
    const defaultAgentName = t('composer.agentDefaultName');
    const isDefaultAgent =
      pickedPersona === undefined &&
      (execution.profile === undefined || execution.profile === '' || execution.profile === 'agent');
    const compactAgentLabel = pickedPersona?.name
      ?? (!isDefaultAgent && execution.profile !== undefined
        ? execution.profile
        : defaultAgentName);
    const compactEfforts = externalExecution ? executorEfforts : efforts;
    const compactEffortValue = isNativeExecutor(execution.executor)
      ? statusEffort
      : (execution.overrides?.thinking ?? undefined);
    const compactEffortLabel =
      compactEffortValue !== undefined &&
      compactEffortValue !== '' &&
      (compactEfforts === undefined || compactEfforts.length > 0)
        ? formatThinkingEffortWord(compactEffortValue, t)
        : undefined;
    const compactIdentityLabel = [compactAgentLabel, modelShortLabel]
      .filter((part): part is string => part !== undefined && part !== '')
      .join(' · ');
    const compactPillLabel = isDefaultAgent && modelShortLabel !== undefined && modelShortLabel !== ''
      ? modelShortLabel
      : compactIdentityLabel;
    const compactFullLabel = [compactIdentityLabel, compactEffortLabel]
      .filter((part): part is string => part !== undefined && part !== '')
      .join(' · ');
    const compactLeadingIcon = pickedPersona !== undefined ? (
      <PersonaAvatar persona={pickedPersona} size={16} decorative className="!rounded-full shrink-0" />
    ) : (
      <Icon
        name={resolveProfileIcon({
          profile: execution.profile,
          executor: execution.executor,
          main: isMain,
          hasFile: execution.profile_file !== undefined,
        })}
        size={14}
        className={`shrink-0 ${STATUS_SEGMENT_ICON_CLASS}`}
      />
    );
    statusSegments.push({
      key: 'compact-model',
      node: (
        <CompactModelSheet
          icon={compactLeadingIcon}
          label={compactPillLabel}
          effortLabel={compactEffortLabel}
          title={compactFullLabel}
          ariaLabel={compactFullLabel}
          profileNode={profileSegmentNode}
          executionNode={executionSegmentNode}
        />
      ),
    });
  }
  if (execution === undefined && !isExternalClient) {
    statusSegments.push({
      key: 'model',
      node: externalExecution && isMain ? (
        <ExternalModelChoice
          key={executorModelsKey.join('\0')}
          choice={{ ...selectedExecution, overrides: { ...selectedExecution.overrides, model: validatingModel } }}
          engineLabel={engineLabel(executorId!, executorId!, executorCatalog)}
          executorResponse={executorModelResponse}
          executorRefreshBusy={executorRefreshCurrent && executorRefresh.isPending}
          executorRefreshFailed={executorRefreshCurrent && executorRefresh.isError}
          onRefreshExecutorModels={() => { executorRefresh.mutate({ id: executorId!, key: executorModelsKey }); }}
          onChange={(next) => {
            if (onChangeExecution !== undefined) onChangeExecution({ ...selectedExecution, overrides: { ...selectedExecution.overrides, model: next ?? null, thinking: next === undefined ? null : selectedExecution.overrides?.thinking } });
            else void onChangeModel(next);
          }}
        />
      ) : (
        <ModelChip
          modelOptions={externalExecution ? executorModelOptions : modelOptions}
          models={models}
          activeAlias={activeAlias}
          modelBinding={modelBinding}
          hasCatalog={externalExecution ? executorModelWritable : engine === undefined && (models.length > 0 || aliases.length > 0)}
          engineLabel={externalExecution && !executorModelWritable ? engineLabel(executorId!, executorId!, executorCatalog) : engine?.label}
          executorLabel={externalExecution ? engineLabel(executorId!, executorId!, executorCatalog) : undefined}
          openSignal={modelMenuSignal}
          model={activeBindingSetting?.model ?? (externalExecution ? validatingModel : model)}
          resolvedModelKey={activeBindingSetting === undefined ? resolvedModelKey : statusModel?.id}
          effectiveModel={effectiveModel}
          shortLabel={modelShortLabel}
          modelSource={modelSource}
          disabled={!isMain && disabled}
          onChangeModel={(next) => {
            if (externalExecution) return writeExecutorModel(next);
            const candidate = next ?? selectionDefaultModel ?? serverDefaultModel;
            const resolvedForProjection = aliases.find((alias) => alias.name === candidate)?.primary_model ?? candidate;
            const state = projectedProfileModelState(modelProjection, models, resolvedForProjection, modelSelectionPosition);
            if (state === 'blocked') {
              pushToast({ tone: 'error', text: t('selection.modelMenuBlocked', { source: modelRuleSource }) });
              return false;
            }
            return onChangeModel(next);
          }}
          efforts={externalExecution ? executorEfforts : modelThinkingEffortsForDisplay(statusModel?.support_efforts ?? efforts, statusModel !== undefined && catalogModelSupportsEffort(statusModel, 'off'))}
          effort={statusEffort}
          onChangeEffort={onChangeEffort}
          domainNote={modelDomainState === 'warning' ? t('selection.modelMenuWarning', { source: modelRuleSource }) : undefined}
        />
      ),
    });
  }
  if (bindingSetting !== undefined) {
    statusSegments.push({
      key: 'binding-setting',
      node: <span data-binding-setting={bindingSetting.state} className="flex min-w-0 items-center gap-1.5 text-[11px] text-ink-faint" title={bindingSetting.error}>
        <span>{t(`modelSwitch.setting.${bindingSetting.state}`)}</span>
        {bindingSetting.onRetry !== undefined ? (
          <button
            type="button"
            data-binding-setting-retry
            disabled={bindingSetting.busy}
            className="cursor-pointer underline hover:text-ink disabled:cursor-default disabled:opacity-50"
            onClick={bindingSetting.onRetry}
          >
            {t('common.retry')}
          </button>
        ) : null}
        {bindingSetting.onDismiss !== undefined ? (
          <button
            type="button"
            data-binding-setting-dismiss
            disabled={bindingSetting.busy}
            className="cursor-pointer underline hover:text-ink disabled:cursor-default disabled:opacity-50"
            onClick={bindingSetting.onDismiss}
          >
            {t('modelSwitch.setting.dismiss')}
          </button>
        ) : null}
      </span>,
    });
  }
  if (pendingModelSwitch !== undefined) {
    statusSegments.push({
      key: 'model-switch',
      node: (
        <span
          data-model-switch-pending={pendingModelSwitch.mode}
          title={`${t(pendingSwitchPrefix)}${pendingSwitchLabel} — ${t('modelSwitch.pendingChipTitle')}`}
          // A narrow composer drops this chip entirely and says the same thing
          // in words above the input instead of clipping it to "fixture/…".
          className="@max-[30rem]/composer:hidden flex h-7 max-w-56 min-w-0 items-center px-1.5 text-[12px] font-normal text-accent-ink"
        >
          {/* The width cap matches the model chip's, so a long target id
              truncates where the model beside it would. */}
          <span className="truncate">
            {t(pendingSwitchPrefix)}
            {pendingSwitchLabel}
          </span>
        </span>
      ),
    });
  }
  if (execution === undefined && pendingRuntimeControls !== undefined && pendingRuntimeControlParts.length > 0) {
    const label = pendingRuntimeControlParts.join(' · ');
    statusSegments.push({
      key: 'runtime-controls-pending',
      node: (
        <span
          data-runtime-controls-pending
          title={pendingRuntimeControls.model !== undefined || pendingRuntimeControls.thinking !== undefined
            ? t('modelSwitch.pendingChipTitle')
            : t('composer.execution.pendingTitle')}
          className="flex h-7 max-w-64 min-w-0 items-center gap-1 px-1.5 text-[12px] font-normal text-accent-ink"
        >
          <span className="min-w-0 truncate">{t('composer.execution.pendingSuffix', { name: label })}</span>
          {onCancelRuntimeControls !== undefined ? (
            <button
              type="button"
              data-runtime-controls-cancel
              aria-label={t('modelSwitch.action.cancel')}
              title={t('modelSwitch.action.cancel')}
              onClick={onCancelRuntimeControls}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-ink-faint transition-colors hover:bg-ink/[0.06] hover:text-ink focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none pointer-coarse:h-8 pointer-coarse:w-8"
            >
              <Icon name="close" size={12} />
            </button>
          ) : null}
        </span>
      ),
    });
  }
  if (isMain || (!disabled && !externalExecution)) {
    statusSegments.push({
      key: 'permission',
      node: (
        <PermissionSelect
          open={modeOpen}
          compact={toolbarCrowded}
          onOpenChange={setModeOpen}
          value={permissionMode}
          onChange={onChangePermissionMode}
          nativeAutoPermission={nativeAutoPermission}
        />
      ),
    });
    if (!phoneMode && isMain && sessionId !== undefined) {
      statusSegments.push({
        key: 'output-layer',
        node: <OutputLayerSelect sessionId={sessionId} />,
      });
    }
  }

  return (
    <ComposerCardContext.Provider value={cardRef}>
    <div className="@container/composer-shell w-full min-w-0">
    <div className={messageEditing ? 'group/composer' : 'group/composer px-3 pb-3 @[560px]/composer-shell:px-6 @[560px]/composer-shell:pb-5'} data-composer-variant={variant}>
      {composerContextMenu}
      {ssh.dialog}
      {/* One width axis with the transcript: the conversation shell declares
          --kiki-chat-content-width; the 760px fallback is defensive. */}
      <div className="@container/composer mx-auto w-full min-w-0 max-w-[var(--kiki-chat-content-width,760px)]">
        {!isMain && replyingTo !== undefined ? (
          <p data-composer-replying-to className="mb-1.5 truncate px-1 text-[12px] text-ink-faint">
            {t('composer.replyingTo', { agent: replyingTo })}
          </p>
        ) : null}
        {modelSwitchError !== undefined ? (
          <p data-model-switch-error className="mb-1.5 flex flex-wrap items-center gap-2 px-1 text-[12px] leading-snug text-danger">
            <span className="min-w-0 break-words" title={modelSwitchError.detail}>
              {t('modelSwitch.listFailed')}
            </span>
            <button
              type="button"
              onClick={modelSwitchError.onRetry}
              className="shrink-0 rounded-full border border-hairline px-2 py-0.5 font-normal text-ink-soft transition-colors hover:border-accent hover:text-ink pointer-coarse:h-8"
            >
              {t('common.retry')}
            </button>
          </p>
        ) : null}
        {/* A queued switch is named in words here while the toolbar is too
            narrow to say it: the model that is on its way matters more than the
            one already bound, and a wrapped line beats a clipped label. */}
        {pendingModelSwitch !== undefined ? (
          <p
            data-model-switch-pending-line={pendingModelSwitch.mode}
            className="mb-1.5 flex items-start gap-1.5 px-1 text-[12px] leading-snug text-accent-ink @min-[30rem]/composer:hidden"
          >
            <Icon name="arrowRight" size={12} className="mt-[3px]" />
            <span className="min-w-0 break-words">
              {t(pendingSwitchLine, {
                model: pendingSwitchLabel ?? pendingModelSwitch.to,
                effort: pendingSwitchEffort ?? '',
                mode: t(`modelSwitch.modeName.${pendingModelSwitch.mode}` as I18nKey),
              })}
            </span>
          </p>
        ) : null}
        {selectionBlocked || selectionCatalogError !== null ? <div data-selection-diagnostic role={selectionBlocked ? 'alert' : 'status'} className="mb-2 max-h-[min(10rem,25dvh)] space-y-1 overflow-y-auto overscroll-contain break-words rounded-lg border border-hairline bg-paper px-3 py-2 text-[11.5px] text-danger">
          {selectionCatalogError !== null ? <p className="max-h-20 overflow-y-auto overscroll-contain break-words">{t('selection.catalogError', { detail: selectionCatalogError.message })}</p> : null}
          {invalidProfile ? (
            <div className="flex flex-wrap items-center gap-2">
              <p>{t('selection.profileInvalid', { value: agentProfile! })}</p>
              {onChangeExecution !== undefined && execution !== undefined ? (
                <button
                  type="button"
                  data-reset-invalid-profile
                  className="underline"
                  onClick={() => {
                    onChangeExecution({ ...execution, profile: undefined, profile_file: undefined });
                  }}
                >
                  {t('composer.agentDefaultName')}
                </button>
              ) : null}
            </div>
          ) : null}
          {invalidModel ? (
            <p>
              {/* The sentence is the recovery: it opens the model chip's own
                  menu, which already lists the catalog that just loaded. */}
              <button type="button" className="underline" onClick={() => { setModelMenuSignal((n) => n + 1); }}>
                {t('selection.modelInvalid', { value: validatingModel! })}
              </button>
            </p>
          ) : null}
          {invalidModelDomain ? (
            <div className="flex flex-wrap items-center gap-2">
              <p data-model-menu-blocked>{modelDomainState === 'unknown'
                ? t(frozenMenuQuery.isPending ? 'selection.modelMenuPending' : 'selection.modelMenuError')
                : t('selection.modelMenuBlocked', { source: modelRuleSource })}</p>
              {modelDomainState === 'blocked' ? (
                <>
                  {normalizedModel !== undefined && projectedProfileModelState(modelProjection, models, selectionDefaultModel ?? normalizedServerDefaultModel, modelSelectionPosition) !== 'blocked' ? (
                    <button
                      type="button"
                      data-reset-invalid-model-domain
                      className="underline"
                      onClick={() => { void onChangeModel(undefined); }}
                    >
                      {t('composer.execution.defaultModelOption')}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    data-open-model-menu-recovery
                    className="underline"
                    onClick={() => { setModelMenuSignal((n) => n + 1); }}
                  >
                    {locale === 'zh' ? '选择可用模型' : 'Choose allowed model'}
                  </button>
                </>
              ) : null}
            </div>
          ) : null}
          {modelDomainState === 'unknown' && frozenMenuQuery.isError ? <button type="button" className="min-h-9 underline" onClick={() => { void frozenMenuQuery.refetch(); }}>{t('common.retry')}</button> : null}
          {invalidEffort ? <p>{t('selection.effortInvalid', { value: effort! })}</p> : null}
          {selectionCatalogError !== null ? <button type="button" className="underline" onClick={() => { void modelsQuery.refetch(); if (validateProfile) void agentProfilesQuery.refetch(); if (validateFile) void filePreviewQuery.refetch(); }}>{t('common.retry')}</button> : null}
          {invalidEffort && selectedModel?.default_effort !== undefined && catalogModelSupportsEffort(selectedModel, selectedModel.default_effort) ? <button type="button" className="underline" onClick={() => { onChangeEffort(selectedModel.default_effort); }}>{t('selection.resetEffort')}</button> : null}
        </div> : null}
        {/* A draft is in progress: the pending decision waits on a bar
            instead of taking the card; the bar hands the card over. */}
        {offerTakeover ? (
          <button
            type="button"
            data-needs-you-banner
            onClick={takeOver}
            title={t('composer.needsYou.bannerTitle')}
            className="anim-enter mx-3 mb-1.5 flex min-h-9 w-[calc(100%-1.5rem)] items-center gap-2 rounded-[12px] bg-attention-soft px-3 text-left text-[13px] transition-colors duration-[var(--kiki-motion-quick)] hover:bg-attention-soft/80 focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none pointer-coarse:min-h-11"
          >
            <LifeMark markId="composer-needs-you-bar" life="waiting" tone="bg-attention" />
            <span className="min-w-0 flex-1 truncate font-normal text-attention">{tp('composer.needsYou.banner', needsYouCount)}</span>
            <span className="flex shrink-0 items-center gap-1 text-[12px] font-normal text-attention">
              {t('composer.needsYou.bannerAction')}
              <Icon name="arrowRight" size={12} />
            </span>
          </button>
        ) : null}
        {header}
        {remoteTarget !== null ? (
          <p
            data-composer-remote-target
            className="mb-1.5 flex items-center gap-1.5 truncate px-1 text-[12px] leading-snug text-ink-faint"
          >
            <Icon name="web" size={12} className="shrink-0" />
            <span className="min-w-0 truncate">
              {t('composer.remoteTarget', { label: remoteTargetLabel === '' ? remoteTarget.endpoint : remoteTargetLabel })}
            </span>
          </p>
        ) : null}
        <div
          ref={cardRef}
          data-composer-card
          data-kiki-part="composer"
          data-run-mode={runMode}
          data-composer-takeover={takenOver ? '' : undefined}
          className={`composer-card relative rounded-[18px] bg-panel transition-[box-shadow] duration-[var(--kiki-motion-quick)] ${
            dropHighlight ? 'ring-2 ring-accent/50' : runMode !== 'normal' && !takenOver ? 'ring-1 ring-accent/25' : ''
          } ${takenOver ? 'ring-1 ring-attention/35' : ''}`}
          onDragEnter={(event) => {
            if (!dragHasFiles(event)) return;
            event.preventDefault();
            dragDepthRef.current += 1;
            setDragActive(true);
          }}
          onDragOver={(event) => {
            if (dragHasFiles(event)) event.preventDefault();
          }}
          onDragLeave={(event) => {
            if (!dragHasFiles(event)) return;
            dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
            if (dragDepthRef.current === 0) setDragActive(false);
          }}
          onDrop={(event) => {
            dragDepthRef.current = 0;
            setDragActive(false);
            const files = [...event.dataTransfer.files];
            if (files.length === 0) return;
            event.preventDefault();
            if (disabled) return;
            dropFiles(files);
          }}
        >
          {dropHighlight ? (
            <div className="pointer-events-none absolute inset-0 z-20 rounded-[18px] border-2 border-dashed border-accent/60 bg-panel/85" />
          ) : null}
          {/* The takeover: the pending decision is the card's body. The input
              below stays mounted (hidden) so the draft, caret and undo
              history are exactly where the user left them. */}
          {takenOver ? needsYou.render(
            <button
              type="button"
              data-needs-you-back
              onClick={backToInput}
              className="flex min-h-10 w-full items-center gap-2 rounded-b-[18px] border-t border-hairline px-3 text-left text-[12.5px] text-ink-faint transition-colors duration-[var(--kiki-motion-quick)] hover:bg-ink/[0.025] hover:text-ink-soft focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none pointer-coarse:min-h-11"
            >
              <Icon name="edit" size={12} className="shrink-0" />
              {draftHasContent ? (
                <>
                  <span className="shrink-0">{t('composer.needsYou.draftKept')}</span>
                  <span data-needs-you-draft className="min-w-0 flex-1 truncate text-ink-soft">{text.split('\n')[0]}</span>
                  {attachments.length + (annotations?.length ?? 0) + quoteItems.length > 0 ? (
                    <span className="shrink-0 tabular-nums">
                      {tp('composer.needsYou.extras', attachments.length + (annotations?.length ?? 0) + quoteItems.length)}
                    </span>
                  ) : null}
                  <span className="shrink-0 font-normal text-ink-soft">{t('composer.needsYou.backToInput')}</span>
                </>
              ) : (
                <span className="min-w-0 flex-1">{t('composer.needsYou.backToInput')}</span>
              )}
            </button>,
          ) : null}
          <div hidden={takenOver} data-composer-body>
          {/* Subtraction-first 2-3 row Composer interior:
              1. Optional transient edit banner (queueEditing) OR 1-row 44px horizontal shelf (data-context-tray).
              2. Primary editor (<ComposerInput /> + floating / and @ menus).
              3. Calm action toolbar (data-composer-toolbar).
              Session SSH and active plugin capsules live in the bare external ContextStrip below. */}
          {hasModeBanner ? (
            <div data-composer-mode-banner className="flex flex-col gap-1.5 px-3 pt-2.5 pb-1">
              {queueEditing ? (
                <div
                  data-queue-edit-banner
                  className="anim-enter flex items-center gap-2 rounded-md bg-amber-card px-3 py-1.5"
                >
                  <span aria-hidden className="flex h-4 shrink-0 items-center text-amber-ink">
                    <Icon name="edit" />
                  </span>
                  <p className="min-w-0 flex-1 truncate text-[11.5px] leading-snug text-amber-ink">
                    {/* A touch keyboard's Enter is the newline key, so the hint
                        names no keys there; ✓ and ✕ are right beside it. */}
                    {t(
                      phoneMode
                        ? 'composer.queueEditBannerTouch'
                        : sendShortcut === 'cmd-enter'
                          ? 'composer.queueEditBannerCmdEnter'
                          : 'composer.queueEditBanner',
                    )}
                  </p>
                  <button
                    type="button"
                    aria-label={t('composer.queueEditCancel')}
                    title={t('composer.queueEditCancel')}
                    disabled={turnInFlight}
                    onMouseDown={(event) => { event.preventDefault(); }}
                    onClick={() => { cancelQueueOrMessageEdit(); }}
                    className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-amber-ink/60 transition-colors hover:bg-amber-ink/10 hover:text-amber-ink"
                  >
                    <Icon name="close" size={12} />
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
          {/* Unified single-row 44px horizontal attachment shelf + inline draft alerts. */}
          {hasLayer2 ? (() => {
            const shelfItems: ReactNode[] = [];
            for (const attachment of payloadAttachments) {
              const chipKey = attachmentKeyOf(attachment);
              const remove = () => {
                revokeAttachmentPreviewUrl(attachment);
                if (attachment.kind === 'image' && attachment.previewUrl.startsWith('blob:')) {
                  URL.revokeObjectURL(attachment.previewUrl);
                }
                updateAttachments((current) => current.filter((item) => item !== attachment));
              };
              if (attachment.kind === 'file') {
                shelfItems.push(
                  <ComposerFileTile
                    key={chipKey}
                    variant="shelf"
                    path={attachment.path}
                    name={attachment.name}
                    isDir={attachment.isDir}
                    subtitle={fileExtensionTag(attachment.name, attachment.isDir, locale === 'zh' ? '目录' : 'DIR')}
                    leading={<FileGlyph dir={attachment.isDir} />}
                    onRemove={remove}
                    removeLabel={t('composer.removeAttachment', { name: attachment.name })}
                  />,
                );
                continue;
              }
              if (attachment.kind === 'retained') {
                const part = attachment.content;
                const src = part.type === 'image'
                  ? (attachment.previewUrl ?? (part.source.kind === 'base64'
                      ? `data:${part.source.media_type};base64,${part.source.data}`
                      : part.source.kind === 'url' && /^(?:data:|blob:|https?:)/.test(part.source.url) ? part.source.url : undefined))
                  : undefined;
                if (part.type === 'image' && src !== undefined) {
                  shelfItems.push(
                    <ImageTile key={chipKey} variant="shelf" src={src} name={attachment.name}
                      onOpen={onOpenImage === undefined ? undefined : () => { onOpenImage(src, attachment.name); }}
                      onRemove={remove} removeLabel={t('composer.removeAttachment', { name: attachment.name })} />,
                  );
                } else {
                  const mediaSubtitle = part.type === 'audio'
                    ? (locale === 'zh' ? '音频' : 'AUDIO')
                    : part.type === 'video'
                      ? (locale === 'zh' ? '视频' : 'VIDEO')
                      : fileExtensionTag(attachment.name, false, 'DIR');
                  const mediaGlyph = part.type === 'audio' ? (
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden className="shrink-0 text-ink-soft">
                      <path d="M6 12.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Zm0 0V4.5l7-1.5v7.5m0 0a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Z" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  ) : part.type === 'video' ? (
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden className="shrink-0 text-ink-soft">
                      <rect x="2" y="3.5" width="8.5" height="9" rx="1.5" stroke="currentColor" strokeWidth="1.25" />
                      <path d="m10.5 6.8 3.5-2v6.4l-3.5-2" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" />
                    </svg>
                  ) : (
                    <FileGlyph dir={false} />
                  );
                  shelfItems.push(
                    <TextTile
                      key={chipKey}
                      variant="shelf"
                      title={attachment.name}
                      subtitle={mediaSubtitle}
                      leading={mediaGlyph}
                      dataAttrs={{ 'data-retained-media': part.type }}
                      onRemove={remove}
                      removeLabel={t('composer.removeAttachment', { name: attachment.name })}
                    >
                      <span className="min-w-0 truncate">{attachment.name}</span>
                    </TextTile>,
                  );
                }
                continue;
              }
              if (attachment.kind === 'upload') {
                const name = attachment.name === '' ? t('attach.pastedFile') : attachment.name;
                const uploading = attachment.fileId === undefined;
                const extTag = fileExtensionTag(name, false, 'DIR');
                shelfItems.push(
                  <TextTile
                    key={chipKey}
                    variant="shelf"
                    title={`${attachment.name} · ${attachment.mediaType} · ${formatBytes(attachment.size)}`}
                    subtitle={`${extTag} · ${formatBytes(attachment.size)}`}
                    leading={uploading ? (
                      <span className="status-dot-busy flex h-4 w-4 shrink-0 items-center justify-center">
                        <span className="h-1.5 w-1.5 rounded-full bg-accent" />
                      </span>
                    ) : (
                      <FileGlyph dir={false} />
                    )}
                    ariaLabel={uploading ? t('composer.attachmentUploading') : undefined}
                    dataAttrs={{ 'data-attachment-uploading': uploading ? '' : undefined }}
                    onRemove={remove}
                    removeLabel={t('composer.removeAttachment', { name })}
                  >
                    <span className="min-w-0 truncate">{name}</span>
                  </TextTile>,
                );
                continue;
              }
              const name = attachment.name === '' ? t('attach.pastedImage') : attachment.name;
              if (attachment.data === '') {
                shelfItems.push(
                  <TextTile
                    key={chipKey}
                    variant="shelf"
                    title={t('composer.attachmentReading')}
                    subtitle={t('composer.attachmentReading')}
                    leading={(
                      <span className="status-dot-busy flex h-4 w-4 shrink-0 items-center justify-center">
                        <span className="h-1.5 w-1.5 rounded-full bg-accent" />
                      </span>
                    )}
                    ariaLabel={t('composer.attachmentReading')}
                    dataAttrs={{ 'data-attachment-reading': '' }}
                    onRemove={remove}
                    removeLabel={t('composer.removeAttachment', { name })}
                  >
                    <span className="min-w-0 truncate">{name}</span>
                  </TextTile>,
                );
                continue;
              }
              shelfItems.push(
                <ImageTile
                  key={chipKey}
                  variant="shelf"
                  src={attachment.previewUrl}
                  name={name}
                  detail={formatBytes(attachment.size)}
                  onOpen={onOpenImage === undefined ? undefined : () => { onOpenImage(attachment.previewUrl, name); }}
                  onRemove={remove}
                  removeLabel={t('composer.removeAttachment', { name })}
                />,
              );
            }
            const hasShelfTrack =
              shelfItems.length > 0 ||
              quoteItems.length > 0 ||
              (annotations !== undefined && annotations.length > 0) ||
              draftSkills.length > 0;
            return (
              <div
                data-context-tray
                role="group"
                aria-label={t('composer.contextTrayAria')}
                className="flex flex-col gap-1"
              >
                {hasShelfTrack ? (
                  <div
                    ref={contextShelfRef}
                    data-attachment-chips
                    data-context-shelf
                    className="flex flex-nowrap items-center gap-2 overflow-x-auto px-3 pt-2 pb-1 no-scrollbar"
                  >
                    {annotations !== undefined && annotations.length > 0 ? (
                      <ComposerNotes
                        variant="shelf"
                        annotations={annotations}
                        onRemove={onRemoveAnnotation}
                        onUpdate={onUpdateAnnotation}
                        onLocate={onLocateAnnotation}
                      />
                    ) : null}
                    {quoteItems.map((item) => (
                      <QuoteChip
                        key={item.id}
                        variant="shelf"
                        quote={item.quote}
                        onRemove={quotes === undefined ? onRemoveQuote : onRemoveQuoteItem === undefined ? undefined : () => onRemoveQuoteItem(item.id)}
                      />
                    ))}
                    {draftSkills.map((match) => (
                      <SkillChip
                        key={`skill-${match.skillName}`}
                        variant="shelf"
                        name={match.item.name}
                        description={match.item.description}
                        onRemove={() => { removeDraftSkill(match.skillName); }}
                      />
                    ))}
                    {shelfItems}
                  </div>
                ) : null}
                {attachmentError !== null ? (
                  <div role="alert" data-attachment-error className="flex items-start gap-2 px-3 pt-1 pb-0.5 text-[12px] text-danger">
                    <p className="min-w-0 flex-1">{attachmentError}</p>
                    <button type="button" aria-label={messageEditing ? t('transcript.editErrorDismiss') : t('common.close')} title={messageEditing ? t('transcript.editErrorDismiss') : t('common.close')}
                      className={messageEditing ? 'shrink-0 cursor-pointer rounded px-1 py-0.5 text-[11px] text-danger/80 hover:text-danger hover:underline' : 'shrink-0 rounded p-0.5 text-ink-faint hover:bg-paper hover:text-ink'}
                      onClick={() => { setAttachmentError(null); textareaRef.current?.focus({ preventScroll: true }); }}>
                      {messageEditing ? t('transcript.editErrorDismiss') : <Icon name="close" size={14} />}
                    </button>
                  </div>
                ) : null}
                {slashConfirm !== null ? (
                  <div
                    role="alert"
                    data-slash-confirm
                    className="mx-3 mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md bg-amber-card px-3 py-1.5 text-[12px] font-normal text-amber-ink"
                  >
                    <span>
                      {slashConfirm.reason === 'unknown'
                        ? t('composer.slash.unknownPrompt', { name: slashConfirm.name })
                        : t('composer.slash.disabledPrompt', { name: slashConfirm.name })}
                    </span>
                    <span className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={confirmSendPlain}
                        disabled={!canSend}
                        className="rounded-full border border-amber-ink/30 px-2 py-0.5 text-[11px] transition-colors hover:bg-amber-ink/10 disabled:opacity-50"
                      >
                        {t('composer.slash.sendAnyway')}
                      </button>
                      <button
                        type="button"
                        onClick={() => { setSlashConfirm(null); }}
                        className="rounded-full border border-transparent px-2 py-0.5 text-[11px] text-amber-ink underline transition-colors hover:bg-amber-ink/10"
                      >
                        {t('composer.slash.cancelSend')}
                      </button>
                    </span>
                  </div>
                ) : null}
              </div>
            );
          })() : null}

          {/* Layer 3 — Primary Editor: unobstructed writing area + floating /
              and @ autocomplete menu. Right-click anywhere opens the composer menu. */}
          {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions -- context menu only; the textarea is the keyboard target */}
          <div ref={editorContainerRef} data-composer-editor className="relative px-3 pt-2.5 pb-1" onContextMenu={onComposerContextMenu}>
            {menu !== null ? (
              <div
                data-composer-menu
                role="listbox"
                aria-label={menu.kind === 'slash' ? t('composer.slashAria') : t('composer.filesAria')}
                className={`composer-floating-panel anim-enter absolute right-0 bottom-full left-0 z-40 mb-1.5 max-h-[min(18rem,var(--composer-menu-max-h,calc(var(--kiki-visual-height,100dvh)-var(--kiki-safe-top-inset)-156px)))] overflow-y-auto overscroll-contain p-1 ${POPOVER_SURFACE_CLASS}`}
                // Keep textarea focus while rows are clicked.
                onMouseDown={(event) => { event.preventDefault(); }}
                onMouseLeave={() => { setSlashHoverIndex(null); }}
              >
                {menu.kind === 'slash' ? (
                  <SlashMenuBody
                    items={filteredSlashItems}
                    activeIndex={activeIndex}
                    skillsFailed={skillsQuery.isError}
                    hasSession={skillCatalogReady}
                    onAccept={acceptSlashItem}
                    onHoverRow={setSlashHoverIndex}
                  />
                ) : (
                  <MentionMenuBody
                    items={mentionItems}
                    agentGroups={filteredAgentGroups}
                    agentsFailed={agentReferencesQuery.isError}
                    delegationAvailable={agentCandidateList.delegationAvailable}
                    delegationReason={agentCandidateList.unavailableReason}
                    activeIndex={activeIndex}
                    feed={fsFeed}
                    loading={mentionLoading}
                    query={menu.query}
                    onAccept={acceptMentionItem}
                    onAcceptAgent={acceptMentionAgent}
                  />
                )}
              </div>
            ) : null}
            {slashPreviewItem !== null ? (
              <SkillPreviewCard item={slashPreviewItem} />
            ) : null}
            {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- clicking the editor after Escape re-opens a dismissed trigger menu */}
            <div
              className="contents"
              onClick={() => {
                if (dismissedTriggerRef.current !== null) {
                  dismissedTriggerRef.current = null;
                  const node = textareaRef.current;
                  refreshMenu(node?.value ?? text, node?.selectionStart ?? lastCursorRef.current);
                }
              }}
            >
            <ComposerInput
              inputRef={textareaRef}
              value={renderExternalValue}
              externalRevision={renderExternalRevision}
              ownerKey={draftOwnerKey}
              references={overlayTokens}
              skillSpans={skillSpans}
              label={t('composer.inputAria')}
              enterKeyHint={phoneMode ? 'enter' : undefined}
              onCompositionStart={() => {
                composingRef.current = true;
                externalResetDuringCompositionRef.current = false;
                const currentText = readAuthoritativeLiveText();
                compositionStartTextRef.current = currentText;
                cancelDraftSyncTimer();
                pushUndoSnapshot({ text: currentText, cursor: textareaRef.current?.selectionStart ?? lastCursorRef.current });
                historyIndexRef.current = null;
              }}
              onCompositionEnd={() => {
                if (!composingRef.current) return;
                composingRef.current = false;
                const node = textareaRef.current;
                if (node === null) return;
                const settled = normalizeComposerText(node.value);
                if (externalResetDuringCompositionRef.current) {
                  externalResetDuringCompositionRef.current = false;
                  liveTextRef.current = settled;
                  lastCommittedRef.current = settled;
                  lastEmittedRef.current = settled;
                  if (localTextRef.current !== settled) setLocalText(settled);
                  lastCursorRef.current = node.selectionStart;
                  if (slashConfirm !== null) setSlashConfirm(null);
                  refreshMenu(settled, node.selectionStart);
                  return;
                }
                if (
                  settled === compositionStartTextRef.current &&
                  undoStackRef.current.at(-1)?.text === compositionStartTextRef.current
                ) {
                  undoStackRef.current.pop();
                }
                if (attachmentError !== null && settled !== compositionStartTextRef.current) {
                  setAttachmentError(null);
                }
                commitText(settled, {
                  cursor: node.selectionStart,
                  prevForSyntax: compositionStartTextRef.current,
                  fromComposition: true,
                });
                lastCursorRef.current = node.selectionStart;
                if (slashConfirm !== null) setSlashConfirm(null);
                refreshMenu(settled, node.selectionStart);
              }}
              sessionId={sessionId}
              agentId={agentId}
              autoFocus={messageEditing ? false : autoFocus}
              disabled={disabled}
              onChange={(nextText, cursor) => {
                if (composingRef.current) {
                  cancelDraftSyncTimer();
                  return;
                }
                if (attachmentError !== null) setAttachmentError(null);
                const prevLive = liveTextRef.current;
                const normalizedNext = normalizeComposerText(nextText);
                if (normalizedNext !== prevLive) {
                  const { coalesce, nextEdit } = classifyUndoCoalescing(
                    prevLive,
                    normalizedNext,
                    cursor,
                    lastUndoEditRef.current,
                    Date.now(),
                  );
                  if (!coalesce) {
                    pushUndoSnapshot({ text: prevLive, cursor: lastCursorRef.current });
                  } else if (redoStackRef.current.length > 0) {
                    redoStackRef.current = [];
                  }
                  lastUndoEditRef.current = nextEdit;
                }
                historyIndexRef.current = null;
                recalledCaretUntouchedRef.current = false;
                recalledCaretPosRef.current = null;
                commitText(normalizedNext, { cursor });
                lastCursorRef.current = cursor;
                if (slashConfirm !== null) setSlashConfirm(null);
                refreshMenu(normalizedNext, cursor);
              }}
              onKeyDown={onKeyDown}
              onSelection={(cursor) => {
                lastCursorRef.current = cursor;
                if (recalledCaretUntouchedRef.current && recalledCaretPosRef.current !== null && cursor !== recalledCaretPosRef.current) {
                  recalledCaretUntouchedRef.current = false;
                }
                refreshMenu(textareaRef.current?.value ?? liveTextRef.current, cursor);
              }}
              onFocus={() => {
                inputFocusedRef.current = true;
                setInputFocused(true);
              }}
              onBlur={() => {
                cancelDraftSyncTimer();
                const latest = composingRef.current ? lastCommittedRef.current : readAuthoritativeLiveText();
                if (!composingRef.current) {
                  liveTextRef.current = latest;
                  lastCommittedRef.current = latest;
                }
                if (latest !== localText) setLocalText(latest);
                if (latest !== lastEmittedRef.current) emitChange(latest);
                setMenu(null);
                inputFocusedRef.current = false;
                setInputFocused(false);
                if (textareaRef.current?.disabled) refocusOnEnableRef.current = true;
              }}
              onPaste={(event) => {
                setAttachmentError(null);
                const data = event.clipboardData;
                if (data === null) return;
                const files = [...data.files];
                if (files.length === 0 && host.readClipboardFiles === undefined) return;
                const plain = data.getData('text/plain');
                event.preventDefault();
                void pasteContentRef.current(async () => ({ text: plain, files }));
              }}
              placeholder={
                disabled
                  ? (disabledPlaceholder ?? t('composer.placeholder'))
                  : runMode === 'goal'
                    ? t('composer.goalArmedChip')
                  : busy
                    ? (busyPlaceholder ?? t(busySendsNow ? 'composer.placeholderBusySendsNow' : 'composer.placeholderBusy'))
                    : t('composer.placeholder')
              }
            />
            </div>
          </div>

          {/* Bottom row: attach on the left edge, one quiet status line in the
              middle (each segment opens its own picker), meter + send on the
              right edge. The segments are an ordered list (statusSegments)
              so regrouping them stays a local change. */}
          <div
            data-composer-toolbar
            className="@container/toolbar flex min-w-0 items-center gap-0.5 px-2 pt-1 pb-2 [contain:layout_style]"
          >
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              disabled={disabled}
              onChange={(event) => {
                const files = [...(event.target.files ?? [])];
                // Reset so re-picking the same file fires change again.
                event.target.value = '';
                if (files.length > 0) addFiles(readyAttachmentFiles(files));
              }}
            />
            <input
              ref={photosInputRef}
              data-composer-photos-input=""
              type="file"
              accept="image/*"
              multiple
              className="hidden"
              disabled={disabled}
              onChange={(event) => {
                const files = [...(event.target.files ?? [])];
                event.target.value = '';
                if (files.length > 0) addFiles(readyAttachmentFiles(files));
              }}
            />
            <input
              ref={cameraInputRef}
              data-composer-camera-input=""
              type="file"
              accept="image/*"
              capture="environment"
              className="hidden"
              disabled={disabled}
              onChange={(event) => {
                const files = [...(event.target.files ?? [])];
                event.target.value = '';
                if (files.length > 0) addFiles(readyAttachmentFiles(files));
              }}
            />
            <AddMenu
              view={addView}
              onViewChange={setAddView}
              attachDisabled={disabled}
              onAttach={openAttachPicker}
              keepPlusOnOpen={messageEditing}
              onCaptureCamera={() => { cameraInputRef.current?.click(); }}
              onPickPhotos={() => { photosInputRef.current?.click(); }}
              onRebuild={onRebuildContext === undefined ? undefined : runContextRebuild}
              rebuildDisabled={contextRebuildBusy}
              runMode={!isMain && (disabled || externalExecution) ? undefined : runModeControls}
              ssh={ssh.available ? { count: ssh.joinedCount, renderPanel: ssh.renderPanel, hosts: ssh.hosts, onToggleHost: ssh.toggleHost } : undefined}
              skills={skillCatalogReady && onActivateSkill !== undefined ? {
                items: skillMenuItems,
                status: skillsQuery.isError ? 'error' : skillsQuery.isSuccess ? 'ready' : 'loading',
                onInsert: insertSkillFromMenu,
                onShow: () => { if (skillsQuery.isStale && !skillsQuery.isFetching) void skillsQuery.refetch(); },
              } : undefined}
              plugins={pluginPick.available ? {
                items: pluginPick.items,
                loading: pluginPick.loading,
                failed: pluginPick.failed,
                ...(pluginPick.busyId !== undefined ? { busyId: pluginPick.busyId } : {}),
                onToggle: pluginPick.toggle,
              } : undefined}
              optional={{ sessionId }}
              mcp={mcpPick.available ? {
                items: mcpPick.items,
                loading: mcpPick.loading,
                failed: mcpPick.failed,
                writable: mcpPick.writable,
                busyName: mcpPick.busyName,
                busyAction: mcpPick.busyAction,
                busyOn: mcpPick.busyOn,
                failure: mcpPick.failure,
                onDismissFailure: mcpPick.dismissFailure,
                onShow: mcpPick.onShow,
                onOverride: mcpPick.setOverride,
                onReconnect: mcpPick.reconnect,
                externalEngine,
              } : undefined}
              files={fsSearch === undefined ? undefined : {
                search: fsSearch,
                scopeKey: mentionScopeKey ?? sessionId ?? 'none',
                onMention: mentionFromMenu,
              }}
              extensions={addMenuExtensionItems.length > 0 ? {
                items: addMenuExtensionItems,
                busyKey: pluginSlotBusyKey,
                disabled,
              } : undefined}
              permission={isMain || (!disabled && !externalExecution) ? {
                value: permissionMode,
                onChange: onChangePermissionMode,
              } : undefined}
              timing={sendTimingAvailable && sendTimingDefault !== undefined ? {
                defaultTiming: sendTimingDefault,
                canSendNow: busy && onSendNow !== undefined && !sendNowDegrades,
                busy,
                busySendsNow,
                onPick: (choice: SendTimingChoice) => {
                  if (choice === 'default') send();
                  else if (choice === 'now') send(true);
                  else send(false, choice);
                },
              } : undefined}
            />
            <div
              data-composer-status
              className="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden"
            >
              {/* One row at every width. No separator glyphs: each segment is
                  its own hover target led by a kind icon, so the gaps and the
                  icons do the separating. Who answers (mode, agent, model)
                  sits on the left; what it may do (approvals) is pushed right,
                  next to the meter. Agent and model truncate first. */}
              {(messageEditing ? [] : statusSegments).map((segment) => (
                <div
                  key={segment.key}
                  data-status-segment={segment.key}
                  className={`flex min-w-0 items-center [&>div]:flex [&>div]:min-w-0 ${
                    segment.key === 'permission'
                      ? 'ml-auto shrink-0 pl-1'
                      : segment.key === 'output-layer'
                        ? 'shrink-0 pl-0.5 @max-[34rem]/toolbar:hidden'
                      : segment.key === 'run-mode'
                        ? 'mr-1 shrink-0'
                      : segment.key === 'profile' || segment.key === 'agent'
                        ? 'min-w-0 shrink @max-[30rem]/toolbar:hidden'
                      : segment.key === 'execution'
                        ? 'min-w-0 shrink @max-[30rem]/toolbar:hidden'
                      : segment.key === 'compact-model'
                        ? 'hidden min-w-0 flex-1 @max-[30rem]/toolbar:flex'
                      : 'min-w-0 shrink'
                  }`}
                >
                  {segment.node}
                </div>
              ))}
              {/* CompactModelSheet renders via statusSegments right before
                  permission so narrow toolbars keep [Persona·Model·Effort] on
                  the left and [Permission] anchored on the right. */}
            </div>
            <div className="ml-1 flex shrink-0 items-center gap-1">
              {contextUsage !== undefined ? (
                <div className={keepContextOnNarrow ? 'flex shrink-0 items-center' : 'flex shrink-0 items-center @max-[17.5rem]/toolbar:hidden'}>
                  <ContextMeter
                    used={contextUsage.used}
                    limit={contextUsage.limit}
                    usage={sessionUsage}
                    usageError={sessionUsageError}
                    sessionEphemeral={sessionEphemeral}
                    usageScope={isMain ? 'session' : 'agent'}
                    sessionId={sessionId}
                    agentId={agentId}
                    onCompact={onCompactContext}
                    autoCompact={contextAutoCompact}
                    compactAvailability={compactAvailability}
                  />
                </div>
              ) : null}
              {queueEditing && onQueueEditRemove !== undefined ? (
                // Queue-edit mode: the stop button becomes the remove control
                // for the queued message being edited (two-step: arm, then
                // confirm). Turn abort resumes when the edit ends.
                <button
                  type="button"
                  disabled={turnInFlight}
                  onClick={() => {
                    if (!queueEditRemoveArmed) {
                      setQueueEditRemoveArmed(true);
                      if (queueEditRemoveArmTimerRef.current !== null) {
                        clearTimeout(queueEditRemoveArmTimerRef.current);
                      }
                      queueEditRemoveArmTimerRef.current = setTimeout(() => {
                        setQueueEditRemoveArmed(false);
                        queueEditRemoveArmTimerRef.current = null;
                      }, 5_000);
                      return;
                    }
                    setQueueEditRemoveArmed(false);
                    if (queueEditRemoveArmTimerRef.current !== null) {
                      clearTimeout(queueEditRemoveArmTimerRef.current);
                      queueEditRemoveArmTimerRef.current = null;
                    }
                    onQueueEditRemove();
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape' && queueEditRemoveArmed) {
                      event.preventDefault();
                      setQueueEditRemoveArmed(false);
                    }
                  }}
                  title={queueEditRemoveArmed ? t('composer.queueEditRemoveConfirm') : t('composer.queueEditRemoveTitle')}
                  aria-label={queueEditRemoveArmed ? t('composer.queueEditRemoveConfirm') : t('composer.queueEditRemoveAria')}
                  className={`flex h-8 shrink-0 items-center justify-center rounded-full border transition-colors focus-visible:ring-2 focus-visible:ring-danger/40 focus-visible:outline-none pointer-coarse:h-10 ${
                    queueEditRemoveArmed
                      ? 'gap-1 border-danger/60 bg-danger/10 px-3 text-[11px] text-danger hover:bg-danger/20'
                      : 'w-8 border-danger/40 text-danger hover:bg-danger/10 pointer-coarse:w-10'
                  }`}
                >
                  {queueEditRemoveArmed ? (
                    t('composer.queueEditRemoveConfirm')
                  ) : (
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden>
                      <path
                        d="M2.5 4h11M6.5 4V2.9a.4.4 0 0 1 .4-.4h2.2a.4.4 0 0 1 .4.4V4m-7.2 0 .65 8.15a1.4 1.4 0 0 0 1.4 1.35h3.3a1.4 1.4 0 0 0 1.4-1.35L13.7 4M6.6 6.8v4.4m2.8-4.4v4.4"
                        stroke="currentColor"
                        strokeWidth="1.3"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  )}
                </button>
              ) : busy && onAbort !== undefined ? (
                <button
                  type="button"
                  onClick={onAbort}
                  disabled={abortPending}
                  title={abortPending === true ? t('tasks.stopping') : t('composer.abortTitle')}
                  aria-label={abortPending === true ? t('tasks.stopping') : t('composer.abortTitle')}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-danger/40 text-danger transition-colors hover:bg-danger/10 focus-visible:ring-2 focus-visible:ring-danger/40 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:h-11 pointer-coarse:w-11"
                >
                  <Icon name="stop" size={12} />
                </button>
              ) : null}
              {/* While busy, Send stays mounted beside Stop so a queued prompt
                  has a mouse path too (Enter works as before). The wrapper is
                  the send-timing menu's hover/focus zone and its positioning
                  context; the menu floats above the button. */}
              {/* Message editing ends where it is decided: one quiet circular X
                  left of Send abandons this edit (the message itself is never
                  touched) instead of a second row of controls below the
                  composer. Escape keeps the same meaning, and the X waits while
                  the edit is in flight. */}
              {messageEditing && onQueueEditCancel !== undefined ? (
                <button
                  type="button"
                  data-edit-cancel=""
                  disabled={turnInFlight}
                  onMouseDown={(event) => { event.preventDefault(); }}
                  onClick={() => { cancelQueueOrMessageEdit(); }}
                  title={t('common.cancel')}
                  aria-label={t('common.cancel')}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition-colors duration-[var(--kiki-motion-quick)] hover:bg-ink/[0.05] hover:text-ink focus-visible:ring-2 focus-visible:ring-selected-ink/50 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:h-11 pointer-coarse:w-11"
                >
                  <Icon name="close" size={12} />
                </button>
              ) : null}
              {busy && !canSend && !queueEditing && !messageEditing && onAbort !== undefined ? null : (
              <div
                ref={sendTimingRootRef}
                data-send-timing-root
                className="relative flex items-center"
                onMouseEnter={busy ? openSendTimingOnHover : undefined}
                onMouseLeave={closeSendTimingOnLeave}
                onBlur={onSendTimingBlur}
                onKeyDown={sendTimingKeys}
              >
                <button
                  ref={sendButtonRef}
                  type="button"
                  onClick={() => { closeSendTiming(); send(); }}
                  onKeyDown={onSendTimingButtonKeyDown}
                  disabled={!canSend}
                  aria-haspopup={sendTimingAvailable ? 'menu' : undefined}
                  aria-expanded={sendTimingAvailable ? sendTimingOpen : undefined}
                  aria-controls={sendTimingOpen ? sendTimingMenuId : undefined}
                  title={
                    sendDisabled && !disabled && sendDisabledTitle !== undefined
                      ? sendDisabledTitle
                      : messageEditing ? t('transcript.editSubmitTitle') : queueEditing
                        ? t(sendShortcut === 'cmd-enter' ? 'composer.queueEditConfirmTitleCmdEnter' : 'composer.queueEditConfirmTitle')
                        : busy && sendNowDegrades
                          ? t(sendShortcut === 'cmd-enter' ? 'composer.queueTitlePendingSwitchCmdEnter' : 'composer.queueTitlePendingSwitch')
                        : busy && busySendsNow
                          ? t(sendShortcut === 'cmd-enter' ? 'composer.sendNowTitleCmdEnter' : 'composer.sendNowTitle')
                        : busy
                          ? t(sendShortcut === 'cmd-enter' ? 'composer.queueTitleCmdEnter' : 'composer.queueTitle')
                          : t(sendShortcut === 'cmd-enter' ? 'composer.sendTitleCmdEnter' : 'composer.sendTitle')
                  }
                  aria-label={messageEditing ? t('transcript.editSubmit') : queueEditing ? t('composer.queueEditConfirm') : busy ? t(busySendsNow ? 'composer.sendNowAria' : 'composer.queueAria') : t('composer.sendAria')}
                  data-edit-submit={messageEditing ? '' : undefined}
                  data-send-ready={canSend ? '' : undefined}
                  className={`flex h-8 shrink-0 items-center justify-center transition-colors duration-[var(--kiki-motion-quick)] focus-visible:ring-2 focus-visible:ring-selected-ink/50 focus-visible:outline-none pointer-coarse:h-11 ${
                    sendTimingAvailable && canSend ? 'w-8 rounded-l-full pointer-coarse:w-11' : 'w-8 rounded-full pointer-coarse:w-11'
                  } ${
                    canSend
                      ? 'bg-accent text-primary-foreground hover:bg-accent-deep'
                      : 'bg-paper text-ink-faint'
                  }`}
                >
                  {queueEditing ? (
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
                      <path
                        d="M3 8.5 6.5 12 13 4.5"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  ) : (
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
                      <path
                        d="M2.5 8h10M9 3.5 13.5 8 9 12.5"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  )}
                </button>
                {sendTimingAvailable ? (
                  <button
                    ref={sendTimingCaretRef}
                    type="button"
                    data-send-timing-caret=""
                    aria-label={t('composer.sendTimingAria')}
                    aria-haspopup="menu"
                    aria-expanded={sendTimingOpen}
                    aria-controls={sendTimingOpen ? sendTimingMenuId : undefined}
                    onMouseEnter={openSendTimingOnHover}
                    onMouseLeave={!busy ? cancelPendingSendTimingOpen : undefined}
                    onKeyDown={(event) => { onSendTimingButtonKeyDown(event, 'caret'); }}
                    onClick={(event) => {
                      if (sendTimingOpen) { closeSendTiming(); return; }
                      sendTimingTriggerRef.current = 'caret';
                      if (event.detail === 0) sendTimingFocusRef.current = 'first';
                      setSendTimingOpen(true);
                    }}
                    className={`flex h-8 w-6 shrink-0 cursor-pointer items-center justify-center transition-colors focus-visible:ring-2 focus-visible:ring-selected-ink/50 focus-visible:outline-none pointer-coarse:h-11 pointer-coarse:w-11 ${
                      canSend
                        ? 'rounded-r-full border-l border-primary-foreground/25 bg-accent text-primary-foreground hover:bg-accent-deep'
                        : 'ml-0.5 rounded-full text-ink-faint hover:bg-ink/[0.05] hover:text-ink'
                    }`}
                  >
                    <Icon name="chevron" size={12} className={`transition-transform ${sendTimingOpen ? '-rotate-90' : 'rotate-90'}`} />
                  </button>
                ) : null}
                {sendTimingOpen && sendTimingDefault !== undefined ? (
                  <AnchoredFloatingPopover
                    anchorRef={sendTimingRootRef}
                    side="top"
                    align="end"
                    sideOffset={6}
                    ownerId="composer-send-timing"
                    popupRef={attachSendTimingPanelRef}
                    popupId={sendTimingMenuId}
                    role="menu"
                    ariaLabel={t('composer.sendTimingAria')}
                    dataAttrs={{ 'data-send-timing-menu': '' }}
                    onMouseEnter={openSendTimingOnHover}
                    onMouseLeave={closeSendTimingOnLeave}
                    onEscapeClose={() => { closeSendTiming(true); }}
                    className={`composer-floating-panel anim-enter max-h-[min(var(--available-height,22rem),22rem,calc(100dvh-120px))] w-60 overflow-y-auto overscroll-contain p-1 outline-none ${POPOVER_SURFACE_CLASS}`}
                  >
                    <p className={POPOVER_LABEL_CLASS}>{t('composer.sendTimingAria')}</p>
                    <SendTimingRows
                      defaultTiming={sendTimingDefault}
                      canSendNow={busy && onSendNow !== undefined && !sendNowDegrades}
                      busy={busy}
                      busySendsNow={busySendsNow}
                      onPick={(choice) => {
                        closeSendTiming();
                        if (choice === 'default') send();
                        else if (choice === 'now') send(true);
                        else send(false, choice);
                      }}
                    />
                  </AnchoredFloatingPopover>
                ) : null}
              </div>
              )}
            </div>
          </div>
          </div>
        </div>
        {/* External bare ContextStrip below the composer card:
            Left: working/queue status line first, followed by SSH summary trigger
            (`>_ GPU box +2 ▾` opening upward) and active plugin status capsules.
            Right: SessionRemainder, statusNotice, or takenOver Stop. */}
        {(() => {
          const sendNowHint =
            working !== undefined &&
            text.trim() !== '' &&
            onSendNow !== undefined &&
            !busySendsNow &&
            !queueEditing &&
            !takenOver &&
            !sendNowDegrades
              ? t(sendShortcut === 'cmd-enter' ? 'composer.sendNowHintCmdEnter' : 'composer.sendNowHint')
              : undefined;
          const showWorkingLine = working !== undefined;
          const hasStatusLineContent =
            ssh.resident !== null ||
            hasPluginStatusCapsules ||
            showWorkingLine ||
            statusNotice !== undefined ||
            sessionRemainder !== undefined ||
            (takenOver && busy && onAbort !== undefined);
          if (messageEditing && !hasStatusLineContent) return null;
          return (
            <div data-composer-status-line className="@container/statusline mt-1.5 flex min-h-6 min-w-0 items-center gap-2 px-1 [contain:layout_style]">
              {hasStatusLineContent ? (
                <>
                  {showWorkingLine ? (
                    <ComposerWorkingLine
                      startedAt={working.startedAt}
                      lastResponseAt={working.lastResponseAt}
                      lastResponseAtStore={working.lastResponseAtStore}
                      queued={working.queued}
                      governanceSessionId={(isMain || isBranch) && working.queued === undefined ? sessionId : undefined}
                      governanceAgentId={agentId}
                      sendNowHint={sendNowHint}
                    />
                  ) : null}
                  {ssh.resident}
                  {hasPluginStatusCapsules ? (
                    <PluginStatusCapsules
                      localInsert={localInsert}
                      slots={composerSlots}
                      sessionId={sessionId}
                      workspaceId={workspaceId}
                      disabled={disabled}
                    />
                  ) : null}
                  <span className="flex-1" />
                  {sessionRemainder === undefined ? null : (
                    <SessionRemainder className="shrink" handle={sessionRemainder} />
                  )}
                  {statusNotice === undefined ? null : (
                    <span data-composer-status-notice className="flex min-w-0 shrink items-center gap-1.5 text-[12px] font-normal text-amber-ink">
                      {statusNotice}
                    </span>
                  )}
                  {takenOver && busy && onAbort !== undefined ? (
                    <button
                      type="button"
                      data-composer-status-stop
                      onClick={onAbort}
                      disabled={abortPending}
                      className="relative inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 text-[12px] leading-4 font-normal text-danger transition-colors hover:bg-danger/10 focus-visible:ring-2 focus-visible:ring-danger/40 focus-visible:outline-none disabled:opacity-50 pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-top-1.5 pointer-coarse:after:-bottom-4.5"
                    >
                      <Icon name="stop" size={12} />
                      {abortPending ? t('tasks.stopping') : t('composer.status.stop')}
                    </button>
                  ) : null}
                </>
              ) : null}
            </div>
          );
        })()}
      </div>
    </div>
    </div>
    </ComposerCardContext.Provider>
  );
}

function CompactModelSheet({
  icon,
  label,
  effortLabel,
  title,
  ariaLabel,
  profileNode,
  executionNode,
}: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly effortLabel?: string;
  readonly title: string;
  readonly ariaLabel: string;
  readonly profileNode: ReactNode;
  readonly executionNode: ReactNode;
}) {
  const { locale } = useI18n();
  const phoneMode = usePhoneMode();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  useLayerHistory('compact-model-sheet', open, () => { setOpen(false); });
  useEffect(() => subscribeFloatingGroup(COMPOSER_FLOATING_GROUP, 'compact-model-sheet', () => {
    setOpen(false);
  }), []);
  useEffect(() => {
    if (!open) return;
    notifyFloatingGroupOpen(COMPOSER_FLOATING_GROUP, 'compact-model-sheet', triggerRef.current);
    return registerOverlay('compact-model-sheet');
  }, [open]);
  const guardSubPopoverDismiss = (nextOpen: boolean, eventDetails: { reason?: string; event?: Event; cancel: () => void }) => {
    if (!nextOpen && (eventDetails.reason === 'outside-press' || eventDetails.reason === 'escape-key')) {
      if (typeof document !== 'undefined') {
        const target = eventDetails.event?.target;
        if (target instanceof Element && target.closest(`[${FLOATING_PORTAL_OWNERS_ATTRIBUTE}~="compact-model-sheet"]`) !== null) {
          eventDetails.cancel();
          return;
        }
        if (document.querySelector(`[${FLOATING_PORTAL_OWNERS_ATTRIBUTE}~="compact-model-sheet"]`) !== null) {
          eventDetails.cancel();
          return;
        }
      }
    }
    setOpen(nextOpen);
  };
  if (phoneMode) {
    return (
      <div className="flex min-w-0 flex-1">
        <button
          ref={triggerRef}
          type="button"
          data-compact-model-sheet-trigger=""
          title={title}
          aria-label={ariaLabel}
          aria-expanded={open}
          onClick={() => { setOpen((prev) => !prev); }}
          className={`${STATUS_SEGMENT_CLASS} max-w-full overflow-hidden @max-[30rem]/toolbar:gap-1 @max-[30rem]/toolbar:px-1.5`}
        >
          <span className="shrink-0 @max-[23rem]/toolbar:hidden">{icon}</span>
          <span className="min-w-0 truncate">{label}</span>
          {effortLabel !== undefined ? (
            <span data-compact-model-effort="" className="shrink-0 whitespace-nowrap text-ink-faint">
              · {effortLabel}
            </span>
          ) : null}
          <Icon name="chevron" size={12} className="shrink-0 rotate-90 text-ink-faint" />
        </button>
        {open ? (
          <CompactModelSheetDrawer
            open={open}
            onOpenChange={guardSubPopoverDismiss}
            triggerRef={triggerRef}
            ariaLabel={ariaLabel}
            heading={locale === 'zh' ? '角色与模型' : 'Agent & model'}
            profileNode={profileNode}
            executionNode={executionNode}
          />
        ) : null}
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-1">
      <button
        ref={triggerRef}
        type="button"
        data-compact-model-sheet-trigger=""
        title={title}
        aria-label={ariaLabel}
        aria-expanded={open}
        onClick={() => { setOpen((prev) => !prev); }}
        className={`${STATUS_SEGMENT_CLASS} max-w-full overflow-hidden @max-[30rem]/toolbar:gap-1 @max-[30rem]/toolbar:px-1.5`}
      >
        {icon}
        <span className="min-w-0 truncate">{label}</span>
        {effortLabel !== undefined ? (
          <span data-compact-model-effort="" className="shrink-0 whitespace-nowrap text-ink-faint">
            · {effortLabel}
          </span>
        ) : null}
        <Icon name="chevron" size={12} className="shrink-0 rotate-90 text-ink-faint" />
      </button>
      {open ? (
        <AnchoredFloatingPopover
          anchorRef={triggerRef}
          side="top"
          align="start"
          sideOffset={8}
          ownerId="compact-model-sheet"
          dataAttrs={{ 'data-compact-model-sheet': '' }}
          onOpenChange={guardSubPopoverDismiss}
          className={`anim-enter flex w-[min(22rem,calc(100vw-24px))] flex-col gap-2 rounded-[14px] p-2.5 outline-none ${POPOVER_SURFACE_CLASS}`}
        >
          {profileNode}
          {executionNode}
        </AnchoredFloatingPopover>
      ) : null}
    </div>
  );
}
