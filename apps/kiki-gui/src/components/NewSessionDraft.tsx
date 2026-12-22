/**
 * NewSessionDraft — the workspace/cwd picker state behind the /new full-page
 * draft, the only new-session surface. The hook owns draft persistence
 * (`lib/drafts.ts` key "new"), model/permission state, and the
 * create-then-navigate send path. A slash skill on /new rides the same
 * navigation as a first prompt (`initialSkill`); SessionView activates it
 * after the live controller subscribes.
 *
 * The /new page does not render the Composer here: it registers this state
 * into the conversation shell's composer seat (see NewSessionPage), so the
 * textarea survives the hero → session transition.
 */

import { randomUuid } from '@kiki/session-core/util';
import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { UNSAFE_DataRouterContext } from 'react-router-dom';
import { placeSessionPath } from '../lib/placeRoutes';
import {
  ErrorCode,
  type AuthSummary,
  type NamedAgentProfile,
  type PermissionMode,
  type PersonaSnapshot,
  type PromptSkillActivation,
  type SessionCreate,
  type WorkspaceCatalogEntry,
} from '@kiki/protocol';

import {
  buildPromptContent,
  flushDrafts,
  qualifyPlaceDraftKey,
  readDraft,
  readNewSessionDraft,
  stripThreadRefContext,
  writeComposerState,
  writeDraft,
  writeNewSessionDraft,
  type ComposerAttachment,
  type PersistedNewSessionDraft,
  type SshHostAttachment,
  executionSelectionOf,
  isNativeExecutor,
  readExecutionChoice,
  isBareExternalChoice,
  sendsLegacyControl,
  NATIVE_EXECUTOR,
  profileExecutor,
  type ExecutionChoice,
} from '@kiki/session-core/composer';
import { sortWorkspacesByPinnedThenRecency, sortWorkspacesByRecency } from '@kiki/session-core/sessions';
import {
  composerDefaultsForProfile,
  projectedProfileModelState,
  readSettings,
  resolveCatalogModel,
  resolveEffectiveModel,
  resolveModelSource,
  resolveSelectedEffort,
  resolveSessionModelOverride,
  settingsServerSnapshot,
  settingsSnapshot,
  subscribeSettings,
} from '@kiki/session-core/settings';
import { DEFAULT_AGENT_PROFILE } from './Composer';
import { applyPendingNewSessionCapabilities, bindPendingNewSessionDraft } from './capabilities/newSessionCapabilities';
import { personaDailyDraftKey, personaDailySettingsKey } from './persona/personaNavigation';
import { usePersonaList } from './persona/usePersonas';
import { useHost } from '../host';
import { retryRootReadModelDelay, retryRootReadModelQuery } from '../lib/readModelRetry';
import {
  agentProfileCatalogQueryKey,
  agentProfileCatalogRefetchInterval,
  loadAgentProfileCatalog,
  type AgentProfileCatalogMode,
} from '../lib/agentProfileCatalog';
import { invalidatePersonaSessionLists } from '../lib/personaFreshness';
import { useGuardedNavigate } from './dirtyGuard';
import { runNewSessionHandoff } from '../lib/newSessionHandoff';
import { readFirstSessionMessage, writeFirstSessionMessage, type FirstSessionMessage } from '../lib/newSessionCreation';
import { spaceStorage, type SpaceStorage } from '../lib/spaceStorage';
import { SearchableSelect, type SearchableSelectOption } from './SearchableSelect';
import { useI18n } from '../i18n';
import { errorText } from '@kiki/session-core/i18n';
import { pushToast } from '../lib/toasts';
import { useWorktreeAvailability, workspaceGitState } from '../lib/worktrees';
import { useConnection } from '../state/connection';
import { sshApi } from '../lib/ssh';
import { ApiError } from '../lib/client';
import { useProfileFilePreview } from '../lib/profileFilePreview';
import { profileThinkingDefault } from '../lib/profileThinking';
import { parseServerPermissionMode } from '../lib/permissionModes';

const DRAFT_KEY = 'new';
const remoteDraftStorageKey = (scopeId: string) => `kiki.draft.new.${scopeId}`;

/**
 * A daily draft keeps its own target and settings. Sharing the /new key would
 * hand persona B the project persona A had picked for its daily conversation.
 */
function readDailyDraftSettings(storageKey: string): PersistedNewSessionDraft {
  if (!readSettings().draftPersistence) return {};
  try {
    const value = JSON.parse(spaceStorage.getItem(storageKey) ?? '{}') as unknown;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
    const record = value as Record<string, unknown>;
    return {
      execution: readExecutionChoice(record['execution']),
      workspaceId: typeof record['workspaceId'] === 'string' ? record['workspaceId'] : undefined,
      cwd: typeof record['cwd'] === 'string' ? record['cwd'] : undefined,
      profile: typeof record['profile'] === 'string' ? record['profile'] : undefined,
      modelOverride: typeof record['modelOverride'] === 'string' ? record['modelOverride'] : undefined,
      effortOverride: typeof record['effortOverride'] === 'string' ? record['effortOverride'] : undefined,
      modelFromProfile: typeof record['modelFromProfile'] === 'boolean' ? record['modelFromProfile'] : undefined,
      effortFromProfile: typeof record['effortFromProfile'] === 'boolean' ? record['effortFromProfile'] : undefined,
      prefillSource: typeof record['prefillSource'] === 'string' ? record['prefillSource'] : undefined,
      dismissedPersonaSource: typeof record['dismissedPersonaSource'] === 'string' ? record['dismissedPersonaSource'] : undefined,
    };
  } catch {
    return {};
  }
}

function writeDailyDraftSettings(storageKey: string, draft: PersistedNewSessionDraft): void {
  if (!readSettings().draftPersistence) return;
  try {
    spaceStorage.setItem(storageKey, JSON.stringify(draft));
  } catch {
    return;
  }
}

function readScopedNewSessionDraft(scopeId: string): PersistedNewSessionDraft {
  if (scopeId === 'local' || !readSettings().draftPersistence) return scopeId === 'local' ? readNewSessionDraft() : {};
  try {
    const value = JSON.parse(spaceStorage.getItem(remoteDraftStorageKey(scopeId)) ?? '{}') as unknown;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
    const record = value as Record<string, unknown>;
    return {
      execution: readExecutionChoice(record['execution']),
      workspaceId: typeof record['workspaceId'] === 'string' ? record['workspaceId'] : undefined,
      cwd: typeof record['cwd'] === 'string' ? record['cwd'] : undefined,
      profile: typeof record['profile'] === 'string' ? record['profile'] : undefined,
      modelOverride: typeof record['modelOverride'] === 'string' ? record['modelOverride'] : undefined,
      effortOverride: typeof record['effortOverride'] === 'string' ? record['effortOverride'] : undefined,
      modelFromProfile: typeof record['modelFromProfile'] === 'boolean' ? record['modelFromProfile'] : undefined,
      effortFromProfile: typeof record['effortFromProfile'] === 'boolean' ? record['effortFromProfile'] : undefined,
      prefillSource: typeof record['prefillSource'] === 'string' ? record['prefillSource'] : undefined,
      dismissedPersonaSource: typeof record['dismissedPersonaSource'] === 'string' ? record['dismissedPersonaSource'] : undefined,
    };
  } catch {
    return {};
  }
}

function writeScopedNewSessionDraft(scopeId: string, draft: PersistedNewSessionDraft): void {
  if (scopeId === 'local') return writeNewSessionDraft(draft);
  if (!readSettings().draftPersistence) return;
  try {
    spaceStorage.setItem(remoteDraftStorageKey(scopeId), JSON.stringify(draft));
  } catch {
    return;
  }
}

export interface PersistedCreationIntent {
  readonly creationId: string;
  readonly sessionId: string;
  readonly bodyKey: string;
  readonly body?: SessionCreate;
  readonly handoff?: FirstSessionMessage;
  readonly sshHosts?: readonly SshHostAttachment[];
  readonly status: 'pending' | 'accepted' | 'unknown' | 'conflict';
  readonly evidence?: string;
  readonly reason?: string;
  readonly error?: string;
}

interface CreationWait {
  cancelled: boolean;
  stopWaiting?: () => void;
}

function creationIntentStorageKey(scopeKey: string): string {
  return `kiki.draft.new.intent.${scopeKey}`;
}

export function readPersistedCreationIntent(scopeKey: string, storage: SpaceStorage = spaceStorage): PersistedCreationIntent | undefined {
  if (!readSettings().draftPersistence) return undefined;
  try {
    const raw = storage.getItem(creationIntentStorageKey(scopeKey));
    if (raw === null) return undefined;
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    const creationId = typeof record['creationId'] === 'string' ? record['creationId'] : undefined;
    const sessionId = typeof record['sessionId'] === 'string' ? record['sessionId'] : undefined;
    const bodyKey = typeof record['bodyKey'] === 'string' ? record['bodyKey'] : undefined;
    const status = record['status'] === 'pending' ? 'unknown'
      : record['status'] === 'accepted' || record['status'] === 'unknown' || record['status'] === 'conflict'
      ? record['status'] : undefined;
    if (!creationId || !sessionId || !bodyKey || !status) return undefined;
    return {
      creationId,
      sessionId,
      bodyKey,
      body: typeof record['body'] === 'object' && record['body'] !== null ? record['body'] as SessionCreate : undefined,
      handoff: typeof record['handoff'] === 'object' && record['handoff'] !== null ? record['handoff'] as FirstSessionMessage : undefined,
      sshHosts: Array.isArray(record['sshHosts']) ? record['sshHosts'] as SshHostAttachment[] : undefined,
      status,
      evidence: typeof record['evidence'] === 'string' ? record['evidence'] : undefined,
      reason: typeof record['reason'] === 'string' ? record['reason'] : undefined,
      error: typeof record['error'] === 'string' ? record['error'] : undefined,
    };
  } catch {
    return undefined;
  }
}

export function writePersistedCreationIntent(scopeKey: string, intent: PersistedCreationIntent, storage: SpaceStorage = spaceStorage): void {
  if (!readSettings().draftPersistence) return;
  try {
    storage.setItem(creationIntentStorageKey(scopeKey), JSON.stringify(intent));
  } catch {
    return;
  }
}

export function clearPersistedCreationIntent(scopeKey: string, storage: SpaceStorage = spaceStorage): void {
  try {
    storage.removeItem(creationIntentStorageKey(scopeKey));
  } catch {
    return;
  }
}

function isUnknownCreationError(cause: unknown): boolean {
  if (cause instanceof ApiError) {
    return cause.code < 0 || cause.code === ErrorCode.SESSION_CREATE_OUTCOME_UNKNOWN;
  }
  if (typeof cause === 'object' && cause !== null && 'code' in cause) {
    const code = (cause as { code: unknown }).code;
    return typeof code === 'number' && (code < 0 || code === ErrorCode.SESSION_CREATE_OUTCOME_UNKNOWN);
  }
  return false;
}

function isConflictCreationError(cause: unknown): boolean {
  if (cause instanceof ApiError) {
    return cause.code === ErrorCode.SESSION_CREATE_IDEMPOTENCY_CONFLICT;
  }
  if (typeof cause === 'object' && cause !== null && 'code' in cause) {
    return (cause as { code: unknown }).code === ErrorCode.SESSION_CREATE_IDEMPOTENCY_CONFLICT;
  }
  return false;
}

function clearScopedNewSessionDraft(scopeId: string, storage: SpaceStorage): void {
  const key = scopeId === 'local' ? 'kiki.newSessionDraft' : remoteDraftStorageKey(scopeId);
  try { storage.removeItem(key); } catch { return; }
}

export const AUTO_WORKSPACE_ID = '__auto__';

/**
 * The name the server gives a workspace it had to allocate itself, when a
 * session is created with no target and nothing to reuse. It is an internal
 * handle, not something to show: the date and the id fragment exist so the
 * name is unique on disk, not to be read. A workspace that carries this name
 * says only "kiki made this one", which the product already has words for.
 *
 * A name the user typed is never in this form, so it never matches here — and
 * the date/id suffix only matters while the workspace is still unnamed, since
 * the first thing anybody does with it is rename it.
 */
const AUTO_WORKSPACE_NAME = /^Untitled workspace \d{4}-\d{2}-\d{2} [0-9a-f]{8}$/;

/** Whether this workspace is one the server allocated rather than one the user named. */
export function isAutoCreatedWorkspace(workspace: WorkspaceCatalogEntry | undefined): boolean {
  return workspace !== undefined && AUTO_WORKSPACE_NAME.test(workspace.name);
}

// The temporary choice survives navigating back to /new, but not a window restart.
let ephemeralForWindow = false;

/** Test seam: a fresh window's temporary choice. */
export function resetEphemeralChoiceForTests(): void {
  ephemeralForWindow = false;
}

/** One-shot skill activation carried across the /new → /s/:id navigation. */
export interface DraftSkillHandoff {
  readonly name: string;
  readonly args: string;
  readonly attachments: readonly ComposerAttachment[];
  readonly userInput?: string;
}

/**
 * What a send reads, captured on every render and reached through a ref so the
 * send callback keeps one identity across keystrokes. The engine is part of it
 * because the create body is where an external engine is bound.
 */
/** Hosts preselected on /new, split off before anything becomes a message. */
function sshOf(attachments: readonly ComposerAttachment[]): readonly SshHostAttachment[] {
  return attachments.filter((item): item is SshHostAttachment => item.kind === 'ssh');
}

/** Everything a message carries: a joined host is session state, not content. */
function withoutSsh(attachments: readonly ComposerAttachment[]): readonly ComposerAttachment[] {
  return attachments.filter((item) => item.kind !== 'ssh');
}

/** Build the create-time execution configuration applied before the first handoff runs. */
/**
 * Whether this selection asks for the harness **as it is**: an external engine
 * with no profile of Kiki's, and no session override of its own.
 *
 * Such a run is the user's statement that the engine's own configuration
 * applies, so the create body and the first message after it must not carry
 * Kiki's model, effort or approval mode as overrides. The test is per control
 * though — see `withholdsLegacyControl`, which is what actually decides — so
 * this only reports the case where *nothing* was named.
 */
export function isBareExternalExecution(execution: ExecutionChoice | undefined): boolean {
  return isBareExternalChoice(execution);
}

export function buildNewSessionCreate(input: {
  readonly cwd: string;
  readonly workspaceId?: string;
  readonly profile: string;
  /**
   * Engine (and optional profile of it) the session runs. Sent only when it
   * names something other than the native default, so an ordinary new session
   * keeps the legacy top-level fields the server already understands. A bare
   * external engine sends no profile, which is direct harness execution.
   */
  readonly execution?: ExecutionChoice;
  readonly model?: string;
  readonly thinking?: string;
  readonly permissionMode: PermissionMode;
  readonly planMode: boolean;
  /** Opt-in only: run in a fresh Kiki-managed worktree of the target repository. */
  readonly worktree?: boolean;
  readonly ephemeral?: boolean;
  readonly private?: boolean;
  /**
   * Bind a persona. Its own profile then applies (the profile field is left
   * out so the server does not override it with the default), and model /
   * thinking are sent only when the user picked them after the persona.
   */
  readonly persona?: string;
  /** Whether this session creation claims the persona's fixed daily conversation entrance (D3) */
  readonly personaHome?: boolean;
  /**
   * Whether the user actually moved each control on this draft, as opposed to
   * the page merely displaying a resolved or inherited value. A bare external
   * engine is chosen *as it is*, so a value the user never set must not ride
   * along as a session override: on the execution path the legacy top-level
   * fields are exactly that, and a `permission_mode` the user never picked
   * would decide approvals for a harness they did not configure.
   */
  readonly modelTouched?: boolean;
  readonly effortTouched?: boolean;
  readonly permissionTouched?: boolean;
  readonly creation_id?: string;
}): SessionCreate {
  const persona = input.persona === undefined ? {} : { persona: input.persona, ...(input.personaHome ? { persona_home: true } : {}) };
  // Native with the picked profile is what the legacy fields already say; the
  // selection is sent only when it names a different engine, so no existing
  // session's shape changes.
  const named = input.execution !== undefined && (input.execution.executor !== NATIVE_EXECUTOR || input.execution.profile === undefined);
  // Only a bare external engine withholds the legacy controls, and it withholds
  // them **per control**: naming `overrides.model` is a statement about the
  // model alone and says nothing about approvals, so an engine configured with
  // only a model and effort still keeps its own approval mode. Native keeps
  // them all (it resolves them against Kiki's own defaults, as it always has),
  // and an external engine *with* a profile keeps them because that profile is
  // what supplies them.
  const keep = (control: 'model' | 'thinking' | 'permission_mode', touched: boolean | undefined) =>
    sendsLegacyControl(input.execution, control, touched === true);
  // A withheld control is omitted from the key, not set to `undefined`: the
  // request body then says the same thing the object does, with no reliance on
  // how a given transport treats an explicit undefined.
  const externalConnectionId = input.execution?.external_connection_id;
  const external = externalConnectionId !== undefined;
  const agent_config = {
    ...(input.persona === undefined && !named ? { profile: input.profile } : {}),
    ...(external
      ? input.execution?.profile_file === undefined ? {} : { execution: { executor: NATIVE_EXECUTOR, profile_file: input.execution.profile_file } }
      : named ? { execution: executionSelectionOf(input.execution!) } : {}),
    ...(!external && keep('model', input.modelTouched) && input.model !== undefined ? { model: input.model } : {}),
    ...(!external && keep('thinking', input.effortTouched) && typeof input.thinking === 'string' && input.thinking !== '' ? { thinking: input.thinking } : {}),
    ...(external || keep('permission_mode', input.permissionTouched) ? { permission_mode: input.permissionMode } : {}),
    plan_mode: input.planMode,
  };
  const isolation = input.worktree === true ? { isolation: { kind: 'worktree' as const } } : {};
  const externalClient = externalConnectionId !== undefined ? {
    driver: 'external' as const,
    connectionId: externalConnectionId,
  } : undefined;
  const metadata = input.cwd !== ''
    ? { cwd: input.cwd, externalClient }
    : externalClient === undefined ? undefined : { externalClient };
  return {
    ...(input.creation_id !== undefined ? { creation_id: input.creation_id } : {}),
    metadata,
    workspace_id: input.cwd === '' ? input.workspaceId : undefined,
    ...persona,
    agent_config,
    ...isolation,
    ephemeral: input.ephemeral,
    private: input.private ? true : undefined,
  };
}

export const createSessionInputOf = buildNewSessionCreate;

/** Whether a bound persona shows a greeting the first message would answer. */
export function hasGreeting(persona: PersonaSnapshot | undefined): boolean {
  return persona?.definition.greeting !== undefined && persona.definition.greeting.trim() !== '';
}

/**
 * Basic absolute-path check for the free-text cwd field, across platforms:
 * POSIX `/…`, Windows drive `C:\…` / `C:/…`, or UNC `\\server\…`. Relative
 * paths are rejected — the server would resolve them against its own cwd,
 * which is never what the user meant.
 */
export function isAbsoluteCwdPath(value: string): boolean {
  return /^(?:[a-zA-Z]:[\\/]|\\\\|\/)/.test(value);
}

export function isAbsoluteRemoteCwdPath(value: string): boolean {
  return value.startsWith('/') && !value.includes('\0') && !value.includes('\\');
}

/**
 * Whether /new needs native-provider setup. Both probes must have answered and
 * agree there is no native model; an external execution choice does not depend
 * on Kiki's native provider catalog.
 */
export function needsProviderSetup(
  auth: AuthSummary | undefined,
  models: readonly unknown[] | undefined,
  execution?: Pick<ExecutionChoice, 'executor'>,
): boolean {
  if (execution !== undefined && !isNativeExecutor(execution.executor)) return false;
  if (auth === undefined || models === undefined) return false;
  return !auth.ready && models.length === 0;
}

export function useNewSessionDraft({
  initialWorkspaceId,
  initialProfile,
  initialPersona,
  isDailyDraft,
  prefillNavigationKey,
}: {
  initialWorkspaceId?: string;
  /** `?agent=` prefill — the profile the new session binds at creation. */
  initialProfile?: string;
  /** `?persona=` prefill — the persona the new session binds at creation. */
  initialPersona?: string;
  /** When true, marks this session draft as the persona's daily conversation, claiming the pointer on first send. */
  isDailyDraft?: boolean;
  /** Router history-entry identity survives reload/back but changes on a new navigation. */
  prefillNavigationKey?: string;
} = {}) {
  const host = useHost();
  const queryClient = useQueryClient();
  const router = useContext(UNSAFE_DataRouterContext)?.router;
  const { client, scopeId, spaceKey, connectionId, sshLabel } = useConnection();
  const draftScopeId = scopeId;
  /**
   * A daily draft is the persona's, not the shared `/new` scratch pad: its own
   * text and its own target, keyed by connection scope and persona so two
   * personas (or one persona over SSH and locally) never read each other's.
   */
  const dailyPersonaId = isDailyDraft === true ? initialPersona : undefined;
  const dailySettingsKey = dailyPersonaId === undefined
    ? undefined
    : personaDailySettingsKey(scopeId, dailyPersonaId);
  const draftKey = dailyPersonaId !== undefined
    ? personaDailyDraftKey(scopeId, dailyPersonaId)
    : draftScopeId === 'local'
      ? DRAFT_KEY
      : draftScopeId.startsWith('local:') || draftScopeId.startsWith('remote:')
        ? qualifyPlaceDraftKey(draftScopeId, DRAFT_KEY)
        : `${DRAFT_KEY}:${draftScopeId}`;
  bindPendingNewSessionDraft({ scopeId, spaceKey, connectionId, draftKey });
  const navigate = useGuardedNavigate();
  const { t, locale } = useI18n();
  const liveSettings = useSyncExternalStore(
    subscribeSettings,
    settingsSnapshot,
    settingsServerSnapshot,
  );
  const settings = useMemo(() => readSettings(), []);
  const initialRestoredDraft = useMemo(
    () => (dailySettingsKey === undefined ? readScopedNewSessionDraft(draftScopeId) : readDailyDraftSettings(dailySettingsKey)),
    [dailySettingsKey, draftScopeId],
  );
  const [prefillSource] = useState(() => initialWorkspaceId !== undefined || initialProfile !== undefined
    ? JSON.stringify([initialWorkspaceId ?? null, initialProfile ?? null, prefillNavigationKey ?? null])
    : initialRestoredDraft.prefillSource);
  const applyPrefill = prefillSource !== initialRestoredDraft.prefillSource;

  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<readonly ComposerAttachment[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [creationPending, setCreationPending] = useState(false);

  const [workspaceId, setWorkspaceId] = useState(
    (applyPrefill ? initialWorkspaceId : undefined) ?? initialRestoredDraft.workspaceId ?? '',
  );
  const [cwd, setCwd] = useState(
    applyPrefill && initialWorkspaceId !== undefined ? '' : (initialRestoredDraft.cwd ?? ''),
  );
  const [permissionMode, setPermissionModeState] = useState<PermissionMode>(settings.defaultPermissionMode);
  const setPermissionMode = useCallback((mode: PermissionMode) => {
    permissionTouched.current = true;
    setPermissionModeState(mode);
  }, []);
  const [planMode, setPlanMode] = useState(settings.defaultPlanMode);
  const [goalObjective, setGoalObjective] = useState('');
  // Never persisted: every new draft starts in the current checkout.
  const [worktreeRequested, setWorktreeRequested] = useState(false);
  // Remembered for this window only, so a new window never starts temporary
  // without the user choosing it again.
  const [ephemeral, setEphemeralState] = useState(ephemeralForWindow);
  const [privateSession, setPrivateSessionState] = useState(false);
  const privateTouched = useRef(false);
  const setEphemeral = useCallback((value: boolean) => {
    ephemeralForWindow = value;
    setEphemeralState(value);
    if (value) {
      privateTouched.current = true;
      setPrivateSessionState(false);
    }
  }, []);
  const setPrivateSession = useCallback((value: boolean) => {
    privateTouched.current = true;
    setPrivateSessionState(value);
    if (value) {
      ephemeralForWindow = false;
      setEphemeralState(false);
    }
  }, []);
  const [modelOverride, setModelOverrideState] = useState(() =>
    resolveSessionModelOverride(initialRestoredDraft.modelOverride),
  );
  const [agentProfile, setAgentProfileState] = useState(
    (applyPrefill ? initialProfile : undefined) ?? initialRestoredDraft.profile ?? DEFAULT_AGENT_PROFILE,
  );
  // Which engine the new session runs. Native with the picked profile until
  // the user names an engine of their own; a bare engine sends no profile at
  // all, so the harness runs with its own configuration.
  const [execution, setExecutionState] = useState<ExecutionChoice>(() =>
    !(applyPrefill && initialProfile !== undefined) && initialRestoredDraft.execution !== undefined
      ? initialRestoredDraft.execution
      : { executor: NATIVE_EXECUTOR, profile: (applyPrefill ? initialProfile : undefined) ?? initialRestoredDraft.profile ?? DEFAULT_AGENT_PROFILE, overrides: undefined },
  );
  // The visible effort follows the catalog for ordinary drafts. A persona's
  // inherited preview is not a user override, even when it has the same value.
  const [effortOverride, setEffortOverrideState] = useState<string | undefined>(
    initialRestoredDraft.effortOverride,
  );
  // The persona bound at creation. Kept for this window only (like the
  // temporary choice); `?persona=` prefills it from the Personas page.
  const personaPrefillSource = initialPersona === undefined ? undefined : JSON.stringify([initialPersona, prefillNavigationKey ?? null]);
  const restoredPersona = personaPrefillSource !== undefined && initialRestoredDraft.dismissedPersonaSource === personaPrefillSource ? undefined : initialPersona;
  const [dismissedPersonaSource, setDismissedPersonaSource] = useState(initialRestoredDraft.dismissedPersonaSource);
  const [selectedPersonaId, setSelectedPersonaId] = useState<string | undefined>(restoredPersona);
  const [persona, setPersonaState] = useState<PersonaSnapshot | undefined>(undefined);
  const [personaPending, setPersonaPending] = useState(restoredPersona !== undefined);
  const personaListQuery = usePersonaList({ enabled: selectedPersonaId !== undefined });
  useEffect(() => {
    if (privateTouched.current) return;
    if (selectedPersonaId === undefined) {
      setPrivateSessionState(false);
      return;
    }
    if (personaListQuery.data === undefined) return;
    const summary = personaListQuery.data.find((item) => item.id === selectedPersonaId);
    const shouldBePrivate = summary?.hidden === true;
    setPrivateSessionState(shouldBePrivate);
    if (shouldBePrivate) {
      ephemeralForWindow = false;
      setEphemeralState(false);
    }
  }, [selectedPersonaId, personaListQuery.data]);
  const [selectionRevision, setSelectionRevision] = useState(0);
  const [profileCatalogTransitionPending, setProfileCatalogTransitionPending] = useState(false);
  const profileCatalogTransitionRef = useRef(false);
  const hasNewProfilePrefill = applyPrefill && initialProfile !== undefined;
  const modelOverrideFromProfile = useRef(hasNewProfilePrefill || (initialRestoredDraft.modelFromProfile ?? initialRestoredDraft.profile === undefined));
  const effortOverrideFromProfile = useRef(initialRestoredDraft.effortFromProfile ?? initialRestoredDraft.profile === undefined);
  const modelOverrideFromPersona = useRef(false);
  const effortOverrideFromPersona = useRef(false);
  // Which controls the *user* moved on this draft, as distinct from the values
  // merely resolved onto the page. A bare external engine is run as it is, so
  // only a touched control is sent — see `buildNewSessionCreate`.
  const modelTouched = useRef(!modelOverrideFromProfile.current && initialRestoredDraft.modelOverride !== undefined);
  const effortTouched = useRef(!effortOverrideFromProfile.current && initialRestoredDraft.effortOverride !== undefined);
  const modelChoiceRevision = useRef(0);
  const effortChoiceRevision = useRef(0);
  const permissionTouched = useRef(false);

  // Shares App's metadata catalog without waiting for session counts or Git.
  // A failed read is still distinct from a home with no workspaces yet.
  const workspacesQuery = useQuery({
    queryKey: ['workspaces', 'catalog'],
    queryFn: () => client.listWorkspaceCatalog(),
    staleTime: 30_000,
    retry: retryRootReadModelQuery,
    retryDelay: retryRootReadModelDelay,
  });
  const workspaces = workspacesQuery.data?.items ?? [];
  const workspacesLoading = workspacesQuery.isPending;
  const workspacesReady = workspacesQuery.isSuccess;
  const workspacesFailed = workspacesQuery.isError;
  const workspacesError = workspacesQuery.isError ? errorText(locale, workspacesQuery.error) : null;
  const retryWorkspaces = useCallback(() => { void workspacesQuery.refetch(); }, [workspacesQuery.refetch]);

  const effectiveWorkspace: WorkspaceCatalogEntry | undefined = useMemo(
    () =>
      workspaceId === '' ? (dailyPersonaId === undefined && workspacesReady ? sortWorkspacesByRecency(workspaces)[0] : undefined)
        : workspaceId === AUTO_WORKSPACE_ID ? undefined
        : workspaces.find((w) => w.id === workspaceId),
    [dailyPersonaId, workspaces, workspaceId, workspacesReady],
  );
  // Only a list that answered can be read as "nothing here": a read still in
  // flight, or one that failed, decides nothing, and automatic allocation then
  // needs the user's own choice of it.
  const autoWorkspace = cwd.trim() === '' && effectiveWorkspace === undefined
    && (workspaceId === AUTO_WORKSPACE_ID || (workspaceId === '' && workspacesReady));
  const targetReady = cwd.trim() !== ''
    ? (sshLabel === null ? isAbsoluteCwdPath(cwd.trim()) : isAbsoluteRemoteCwdPath(cwd.trim()))
    : autoWorkspace || (workspacesReady && effectiveWorkspace !== undefined);
  const worktreeRoot = cwd.trim() !== ''
    ? (isAbsoluteCwdPath(cwd.trim()) ? cwd.trim() : undefined)
    : effectiveWorkspace?.root;
  const worktreeAvailability = useWorktreeAvailability(client, {
    root: worktreeRoot,
    remote: sshLabel !== null,
    isGit: workspaceGitState(worktreeRoot, workspaces),
  });
  const worktree = worktreeRequested && worktreeAvailability.kind === 'ready';

  const configQuery = useQuery({
    queryKey: ['config'],
    queryFn: () => client.getConfig(),
    staleTime: 60_000,
  });
  const serverDefaultModel = configQuery.data?.default_model || undefined;
  const serverDefaultPermissionMode = parseServerPermissionMode(configQuery.data?.default_permission_mode);
  const effectivePermissionMode = permissionTouched.current
    ? permissionMode
    : (serverDefaultPermissionMode ?? liveSettings.defaultPermissionMode);

  const modelsQuery = useQuery({
    queryKey: ['models'],
    queryFn: () => client.listModels(),
    staleTime: 60_000,
  });
  const agentProfileCatalogMode = useMemo<AgentProfileCatalogMode>(() => {
    if (!targetReady) return { mode: 'disabled' };
    const directory = cwd.trim();
    if (directory !== '') return { mode: 'cwd', cwd: directory, effective: true };
    if (effectiveWorkspace !== undefined) {
      return { mode: 'workspace', workspaceId: effectiveWorkspace.id, effective: true };
    }
    return { mode: 'unscoped' };
  }, [cwd, effectiveWorkspace, targetReady]);
  const agentProfilesQuery = useQuery({
    queryKey: agentProfileCatalogQueryKey(agentProfileCatalogMode),
    queryFn: () => loadAgentProfileCatalog(client, agentProfileCatalogMode),
    enabled: agentProfileCatalogMode.mode !== 'disabled',
    staleTime: 60_000,
    retry: false,
    refetchInterval: agentProfileCatalogRefetchInterval,
  });
  // First-run readiness: a fresh install has no provider and no model, so the
  // first send would fail deep in the turn. Shares the settings page's query
  // keys so the two surfaces never disagree.
  const authQuery = useQuery({
    queryKey: ['auth'],
    queryFn: () => client.getAuth(),
    staleTime: 10_000,
    retry: false,
  });
  const providerSetupNeeded = needsProviderSetup(authQuery.data, modelsQuery.data?.items, execution);
  // Server default first — the local mirror only fills in when the server
  // has not reported one (matches the session page).
  const inheritedDefault = serverDefaultModel ?? liveSettings.defaultModel;
  const effectiveModel = resolveEffectiveModel(modelOverride, undefined, inheritedDefault);
  const modelSource = resolveModelSource(
    modelOverride,
    undefined,
    liveSettings.defaultModel,
    serverDefaultModel,
  );
  const filePreviewQuery = useProfileFilePreview(execution.profile_file, agentProfileCatalogMode);
  const fileProfile = filePreviewQuery.data?.profile;
  const selectedProfile = execution.profile_file !== undefined
    ? fileProfile
    : agentProfilesQuery.data?.items.find((item) => item.name === agentProfile);
  const effectiveAlias = effectiveModel === undefined
    ? undefined
    : modelsQuery.data?.aliases?.find((alias) => alias.name === effectiveModel);
  const resolvedEffectiveModel = effectiveAlias?.primary_model ?? effectiveAlias?.targets[0]?.model ?? effectiveModel;
  const modelProjectionState = projectedProfileModelState(selectedProfile, modelsQuery.data?.items ?? [], resolvedEffectiveModel, 'main');
  const catalogItem = resolvedEffectiveModel === undefined ? undefined : resolveCatalogModel(modelsQuery.data?.items ?? [], resolvedEffectiveModel);
  const supportedEfforts = catalogItem?.support_efforts;
  const profileEffort = selectedProfile !== undefined && profileExecutor(selectedProfile) === execution.executor
    ? profileThinkingDefault(selectedProfile, effectiveModel, modelsQuery.data?.items ?? []) : undefined;
  const inheritedEffort = persona?.definition.thinkingEffort ?? profileEffort
    ?? (selectedProfile === undefined ? effortOverride : undefined)
    ?? resolveSelectedEffort(supportedEfforts, undefined, catalogItem?.default_effort);
  const effectiveEffort = effortTouched.current ? effortOverride ?? inheritedEffort : inheritedEffort;

  useEffect(() => {
    setDraft(readDraft(draftKey));
    return () => { flushDrafts(); };
  }, [draftKey]);

  const setModelOverride = useCallback((model: string | undefined) => {
    modelOverrideFromPersona.current = false;
    modelOverrideFromProfile.current = false;
    modelTouched.current = true;
    modelChoiceRevision.current += 1;
    setModelOverrideState(model);
    setSelectionRevision((value) => value + 1);
  }, []);
  const setEffortOverride = useCallback((thinking: string | undefined) => {
    effortOverrideFromPersona.current = false;
    effortOverrideFromProfile.current = false;
    effortTouched.current = true;
    effortChoiceRevision.current += 1;
    setEffortOverrideState(thinking);
    setSelectionRevision((value) => value + 1);
  }, []);
  const applyAgentProfile = useCallback((
    items: readonly NamedAgentProfile[],
    name: string,
    targetExecutor?: string,
  ) => {
    const selected = items.find((item) => item.name === name);
    const executor = targetExecutor ?? (selected?.executor || NATIVE_EXECUTOR);
    const isTargetExecutor = (selected?.executor || NATIVE_EXECUTOR) === executor;
    const defaults = isTargetExecutor ? composerDefaultsForProfile(items, name) : {};
    const sameExecutor = executor === execution.executor;
    setExecutionState({ executor, profile: name, profile_file: undefined, overrides: undefined });
    setAgentProfileState(name);
    modelOverrideFromPersona.current = false;
    effortOverrideFromPersona.current = false;
    // A pin replaces the selection. The same engine with no pin keeps the model
    // already chosen, including one taken from the previous profile — unless the
    // new profile restricts models to its menu and excludes the current model, in
    // which case we clear or clamp to the profile's first allowed model instead
    // of immediately locking Send. Crossing engines drops that raw id instead of
    // carrying it.
    if (isTargetExecutor && defaults.model !== undefined) {
      modelOverrideFromProfile.current = true;
      setModelOverrideState(defaults.model);
    } else if (!sameExecutor) {
      modelOverrideFromProfile.current = false;
      setModelOverrideState(undefined);
    } else if (isTargetExecutor && selected?.restrict_models_to_menu === true) {
      const catalogModels = modelsQuery.data?.items ?? [];
      const currentEffective = resolveEffectiveModel(modelOverride, undefined, inheritedDefault);
      const currentState = projectedProfileModelState(selected, catalogModels, currentEffective, 'main');
      if (currentState !== 'allowed') {
        const defaultAllowed = inheritedDefault !== undefined
          && projectedProfileModelState(selected, catalogModels, inheritedDefault, 'main') === 'allowed';
        const firstAllowed = selected.effective_model_aliases?.[0];
        if (defaultAllowed) {
          modelOverrideFromProfile.current = false;
          setModelOverrideState(undefined);
        } else if (firstAllowed !== undefined) {
          modelOverrideFromProfile.current = true;
          setModelOverrideState(firstAllowed);
        } else {
          modelOverrideFromProfile.current = false;
          setModelOverrideState(undefined);
        }
      } else {
        modelOverrideFromProfile.current = false;
      }
    } else {
      modelOverrideFromProfile.current = false;
    }
    if (!effortTouched.current) {
      effortOverrideFromProfile.current = true;
      setEffortOverrideState(isTargetExecutor ? defaults.thinking : undefined);
    }
    setSelectionRevision((value) => value + 1);
  }, [execution.executor, inheritedDefault, modelOverride, modelsQuery.data?.items]);

  useEffect(() => {
    const fromFile = execution.profile_file !== undefined;
    const query = fromFile ? filePreviewQuery : agentProfilesQuery;
    // A target change blocks only the send that is still holding the previous
    // context. Once this render has the new target, a pending or failed catalog
    // must not keep a saved profile from going out.
    profileCatalogTransitionRef.current = false;
    setProfileCatalogTransitionPending(false);
    if (agentProfileCatalogMode.mode !== 'disabled' && query.isPending) return;
    const selected = fromFile ? fileProfile : agentProfilesQuery.data?.items.find((item) =>
      item.name === agentProfile && item.main === true && !item.disabled
    );
    // A file preview validates the declaration itself, not its main-menu membership.
    // Failed previews keep the draft's source and overrides intact for retry.
    if (query.isSuccess && selected !== undefined) {
      const isTargetExecutor = profileExecutor(selected) === execution.executor;
      const defaults = isTargetExecutor ? composerDefaultsForProfile([selected], selected.name) : {};
      if (modelOverrideFromProfile.current && defaults.model !== undefined) setModelOverrideState(defaults.model);
      if (effortOverrideFromProfile.current && defaults.thinking !== undefined) setEffortOverrideState(defaults.thinking);
      if (fromFile && selected.source_file !== undefined) {
        setExecutionState((current) => current.profile_file === selected.source_file
          ? current : { ...current, executor: profileExecutor(selected), profile: undefined, profile_file: selected.source_file });
      }
    }
  }, [agentProfile, execution.profile_file, execution.executor, agentProfileCatalogMode, agentProfilesQuery.data, agentProfilesQuery.isSuccess, agentProfilesQuery.isPending, fileProfile, filePreviewQuery.isSuccess, filePreviewQuery.isPending]);

  useEffect(() => {
    if (dailySettingsKey !== undefined) {
      writeDailyDraftSettings(dailySettingsKey, {
        execution,
        workspaceId: workspaceId || effectiveWorkspace?.id,
        cwd,
        profile: agentProfile,
        modelOverride: modelOverrideFromPersona.current ? undefined : modelOverride,
        effortOverride: effortOverrideFromPersona.current ? undefined : effectiveEffort,
        modelFromProfile: modelOverrideFromProfile.current || modelOverrideFromPersona.current,
        effortFromProfile: !effortTouched.current,
        prefillSource,
        dismissedPersonaSource,
      });
      return;
    }
    writeScopedNewSessionDraft(draftScopeId, {
      execution,
      workspaceId: workspaceId || effectiveWorkspace?.id,
      cwd,
      profile: agentProfile,
      modelOverride: modelOverrideFromPersona.current ? undefined : modelOverride,
      effortOverride: effortOverrideFromPersona.current ? undefined : effectiveEffort,
      modelFromProfile: modelOverrideFromProfile.current || modelOverrideFromPersona.current,
      effortFromProfile: !effortTouched.current,
      prefillSource,
      dismissedPersonaSource,
    });
  }, [dailySettingsKey, draftScopeId, workspaceId, effectiveWorkspace?.id, cwd, agentProfile, execution, modelOverride, effectiveEffort, selectionRevision, prefillSource, dismissedPersonaSource]);

  // A daily draft starts in the persona's own workspace when the persona names
  // one and the user has not already chosen for this draft. A directory the
  // user is still choosing from (or one that has failed) decides nothing, and
  // neither does a workspace list that has not answered yet.
  const dailyDefaultApplied = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (dailyPersonaId === undefined || persona === undefined) return;
    if (persona.definition.id !== dailyPersonaId) return;
    if (dailyDefaultApplied.current === dailyPersonaId) return;
    if (!workspacesReady) return;
    dailyDefaultApplied.current = dailyPersonaId;
    if (workspaceId !== '' || cwd.trim() !== '') return;
    const home = persona.definition.homeWorkspace;
    if (home === undefined) return;
    const named = workspaces.find((workspace) => workspace.id === home)
      ?? workspaces.find((workspace) => workspace.root === home);
    if (named !== undefined) {
      setWorkspaceId(named.id);
      return;
    }
    if (isAbsoluteCwdPath(home)) setCwd(home);
  }, [cwd, dailyPersonaId, persona, workspaceId, workspaces, workspacesReady]);

  const updateDraft = useCallback((text: string) => {
    setDraft(text);
    writeDraft(draftKey, text);
  }, [draftKey]);

  const fromFile = execution.profile_file !== undefined;
  const nativeExecution = isNativeExecutor(execution.executor);
  const bareExternal = !nativeExecution && execution.profile === undefined;
  const validateProfile = !fromFile && !bareExternal && agentProfileCatalogMode.mode !== 'disabled';
  const agentProfileCatalogPending = profileCatalogTransitionPending
    || (cwd.trim() === '' && workspaceId !== AUTO_WORKSPACE_ID && workspacesQuery.isPending)
    || (agentProfileCatalogMode.mode !== 'disabled' && (fromFile ? filePreviewQuery.isPending
      : agentProfilesQuery.isPending || agentProfilesQuery.data?.complete === false));
  const namedProfile = agentProfilesQuery.data?.items.find((item) => item.name === (execution.profile ?? agentProfile));
  const invalidProfile = validateProfile && (namedProfile === undefined
    ? agentProfilesQuery.isSuccess && agentProfilesQuery.data.complete !== false
    : namedProfile.main !== true || namedProfile.disabled);
  const invalidFile = fromFile && fileProfile !== undefined
    && (fileProfile.source_file === undefined || fileProfile.disabled);
  const selectionBlocked = !targetReady || agentProfileCatalogMode.mode === 'disabled'
    || invalidFile || invalidProfile
    || (nativeExecution && !(fromFile && execution.executor !== NATIVE_EXECUTOR) && (
      modelProjectionState === 'blocked'
      || (modelsQuery.isSuccess && modelsQuery.data?.aliasesComplete !== false && effectiveModel !== undefined && catalogItem === undefined)
      || (effectiveEffort !== undefined && catalogItem !== undefined && !supportedEfforts?.includes(effectiveEffort))
    ));

  const unresolvedPersona = selectedPersonaId !== undefined && persona?.definition.id !== selectedPersonaId;

  // Refs keep the send path stable across renders: the /new page publishes a
  // memoized composer element into the conversation shell, and a send that
  // changes identity on every keystroke would defeat the memo.
  const sendContextRef = useRef({
    busy: busy || selectionBlocked || personaPending || unresolvedPersona,
    agentProfileCatalogPending,
    cwd,
    workspaceId,
    effectiveWorkspace,
    modelOverride: (!agentProfilesQuery.isSuccess || agentProfileCatalogPending || persona !== undefined) && (modelOverrideFromProfile.current || modelOverrideFromPersona.current) ? undefined : modelOverride,
    effectiveEffort: (!agentProfilesQuery.isSuccess || agentProfileCatalogPending || persona !== undefined) && (effortOverrideFromProfile.current || effortOverrideFromPersona.current) ? undefined : effectiveEffort,
    agentProfile,
    execution,
    permissionMode: effectivePermissionMode,
    planMode,
    goalObjective,
    worktree,
    ephemeral,
    privateSession,
    persona,
  });
  sendContextRef.current = {
    busy: busy || selectionBlocked || personaPending || unresolvedPersona,
    agentProfileCatalogPending,
    cwd,
    workspaceId,
    effectiveWorkspace,
    modelOverride: (!agentProfilesQuery.isSuccess || agentProfileCatalogPending || persona !== undefined) && (modelOverrideFromProfile.current || modelOverrideFromPersona.current) ? undefined : modelOverride,
    effectiveEffort: (!agentProfilesQuery.isSuccess || agentProfileCatalogPending || persona !== undefined) && (effortOverrideFromProfile.current || effortOverrideFromPersona.current) ? undefined : effectiveEffort,
    agentProfile,
    execution,
    permissionMode: effectivePermissionMode,
    planMode,
    goalObjective,
    worktree,
    ephemeral,
    privateSession,
    persona,
  };

  const scopeIntentKey = dailySettingsKey ?? draftScopeId;
  const intentScope = useMemo(() => ({ storage: spaceStorage.capture(), active: true }), [scopeIntentKey, spaceKey, connectionId]);
  const initialIntent = useMemo(() => readPersistedCreationIntent(scopeIntentKey, intentScope.storage), [scopeIntentKey, intentScope]);

  const selectionReady = !selectionBlocked && !personaPending && !unresolvedPersona;
  const createdForRetry = useRef<PersistedCreationIntent | undefined>(initialIntent);
  const [createdSessionId, setCreatedSessionId] = useState<string | undefined>(
    initialIntent?.status === 'accepted' || initialIntent?.status === 'unknown' ? initialIntent.sessionId : undefined,
  );
  const noticeForIntent = useCallback((intent: PersistedCreationIntent | undefined) =>
    intent?.status === 'accepted' ? t('new.creationAccepted')
      : intent?.status === 'unknown' ? t('new.creationUnknown') : null, [t]);
  const [creationNotice, setCreationNotice] = useState<string | null>(() => noticeForIntent(initialIntent));
  const [hasPreviousCreation, setHasPreviousCreation] = useState(() => readPersistedCreationIntent(`${scopeIntentKey}:previous`, intentScope.storage) !== undefined);
  const creationIntent = useRef<CreationWait | undefined>(undefined);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  useEffect(() => {
    intentScope.active = true;
    creationIntent.current = undefined;
    setBusy(false);
    setCreationPending(false);
    return () => {
      intentScope.active = false;
      if (creationIntent.current !== undefined) {
        creationIntent.current.cancelled = true;
        creationIntent.current.stopWaiting?.();
      }
    };
  }, [intentScope]);
  useEffect(() => {
    if (creationIntent.current !== undefined) return;
    const saved = readPersistedCreationIntent(scopeIntentKey, intentScope.storage);
    createdForRetry.current = saved;
    setCreatedSessionId(saved?.status === 'accepted' || saved?.status === 'unknown' ? saved.sessionId : undefined);
    setCreationNotice(noticeForIntent(saved));
    setError(saved?.error ?? null);
    setHasPreviousCreation(readPersistedCreationIntent(`${scopeIntentKey}:previous`, intentScope.storage) !== undefined);
  }, [scopeIntentKey, intentScope, noticeForIntent]);
  const cancelCreation = useCallback(() => {
    if (creationIntent.current === undefined) return;
    creationIntent.current.cancelled = true;
    creationIntent.current.stopWaiting?.();
    creationIntent.current = undefined;
    setBusy(false);
    setCreationPending(false);
    setCreationNotice(t('new.creationWaiting'));
  }, [t]);
  const dismissCreationIntent = useCallback(() => {
    if (creationIntent.current !== undefined) return;
    clearPersistedCreationIntent(scopeIntentKey, intentScope.storage);
    createdForRetry.current = undefined;
    setCreatedSessionId(undefined);
    setCreationNotice(null);
    setError(null);
  }, [intentScope, scopeIntentKey]);
  const [checkingCreation, setCheckingCreation] = useState(false);
  const checkCreation = useCallback(async () => {
    const pending = createdForRetry.current;
    if (pending === undefined || checkingCreation || creationIntent.current !== undefined) return;
    setCheckingCreation(true);
    try {
      const receipt = await client.getSessionCreation(pending.creationId);
      if (!intentScope.active || createdForRetry.current?.creationId !== pending.creationId) return;
      // An accepted session whose conversation already holds messages has been
      // opened; the recovery entry is done, not a notice to keep showing.
      if (receipt.status === 'completed' && (receipt.session?.message_count ?? 0) > 0) {
        dismissCreationIntent();
        return undefined;
      }
      const next: PersistedCreationIntent = {
        ...pending,
        // A completed receipt confirms acceptance; anything else cannot undo a
        // session the server already created, so an accepted intent never
        // downgrades back to unknown.
        status: receipt.status === 'completed' ? 'accepted'
          : pending.status === 'accepted' || pending.status === 'conflict' ? pending.status : 'unknown',
        evidence: receipt.status,
        sessionId: pending.status === 'accepted' ? pending.sessionId : receipt.session?.id ?? receipt.session_id,
        error: receipt.failure?.message,
      };
      createdForRetry.current = next;
      writePersistedCreationIntent(scopeIntentKey, next, intentScope.storage);
      setCreatedSessionId(next.status === 'accepted' ? next.sessionId : undefined);
      setCreationNotice(noticeForIntent(next));
      setError(next.error ?? null);
      return next;
    } catch (error) {
      if (intentScope.active) setError(errorText(locale, error));
    } finally { if (intentScope.active) setCheckingCreation(false); }
  }, [checkingCreation, client, dismissCreationIntent, intentScope, locale, noticeForIntent, scopeIntentKey]);
  const creationActions = useRef<{ resume(openOnly?: boolean): void | Promise<void> }>({ resume: () => {} });
  const openCreatedSession = useCallback(async () => {
    if (createdForRetry.current?.status !== 'accepted') await checkCreation();
    if (intentScope.active && createdForRetry.current?.status === 'accepted') return creationActions.current.resume(true);
  }, [checkCreation, intentScope]);
  // A persisted "accepted" intent may belong to a conversation that has since
  // been opened (its first message sent). Check once per mount and dismiss it
  // instead of greeting the user with a stale notice. Unknown intents keep
  // their explicit recovery path; accepted ones whose session holds no
  // messages yet were never opened and stay. This runs only against the
  // intent restored from storage, not one this mount just created.
  const initialIntentIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (initialIntent?.status !== 'accepted') return;
    if (initialIntentIdRef.current === initialIntent.creationId) return;
    initialIntentIdRef.current = initialIntent.creationId;
    void checkCreation();
  }, [initialIntent, checkCreation]);
  const createThenNavigate = useCallback((handoff: {
    initialPrompt?: string;
    initialPresentation?: import('@kiki/transcript').TextPresentation;
    initialAttachments?: readonly ComposerAttachment[];
    initialSkill?: DraftSkillHandoff;
    initialSkills?: readonly PromptSkillActivation[];
    /**
     * Hosts preselected on /new. They are session resources, not message
     * content, so they ride the create request (joined before the first
     * prompt) and never the prompt itself.
     */
    sshHosts?: readonly SshHostAttachment[];
    /**
     * A `/goal …` prefix send carries its objective out-of-band: the draft
     * state only catches up on the next render, which is too late for the
     * handoff below.
     */
    goalObjectiveOverride?: string;
  }, recovery?: { openOnly?: boolean }) => {
    const context = sendContextRef.current;
    if (creationIntent.current !== undefined) return;
    const trimmedCwd = context.cwd.trim();
    // A free-text cwd must be an absolute path — a relative one would be
    // resolved against the server's own cwd and silently land elsewhere.
    if (recovery === undefined && trimmedCwd !== '' && (sshLabel === null ? !isAbsoluteCwdPath(trimmedCwd) : !isAbsoluteRemoteCwdPath(trimmedCwd))) {
      setError(sshLabel === null ? t('new.cwdInvalid') : t('connect.sshCwdInvalid'));
      return;
    }
    if (recovery === undefined && (context.busy || profileCatalogTransitionRef.current)) return;
    const bodyWithoutCreation = buildNewSessionCreate({
      cwd: trimmedCwd,
      workspaceId: (context.workspaceId !== '' && context.workspaceId !== AUTO_WORKSPACE_ID) ? context.workspaceId : context.effectiveWorkspace?.id,
      profile: context.agentProfile,
      execution: context.execution,
      model: context.modelOverride,
      thinking: context.effectiveEffort,
      permissionMode: context.permissionMode,
      planMode: context.planMode,
      modelTouched: modelTouched.current,
      effortTouched: effortTouched.current,
      permissionTouched: permissionTouched.current,
      worktree: context.worktree,
      ephemeral: context.ephemeral || undefined,
      private: context.privateSession || undefined,
      persona: context.persona?.definition.id,
      personaHome: isDailyDraft,
    });

    // Returned so the composer's send latch rides the create round trip: a
    // second trigger while this is in flight is ignored, and a failed create
    // releases the latch for retry.
    const bodyKey = JSON.stringify([draftScopeId, bodyWithoutCreation]);
    const retry = createdForRetry.current;
    if (retry !== undefined && recovery === undefined && (retry.bodyKey !== bodyKey || retry.status !== 'accepted')) {
      setCreationNotice(noticeForIntent(retry));
      return checkCreation().then(() => undefined);
    }
    if (retry?.status === 'conflict') return;

    const creationId = retry?.creationId ?? randomUuid().toLowerCase();
    const targetSessionId = retry?.sessionId ?? `session_${creationId}`;
    const body: SessionCreate = retry?.body ?? {
      ...bodyWithoutCreation,
      creation_id: creationId,
    };
    const frozenHandoff: FirstSessionMessage = retry?.handoff ?? {
      ...handoff,
      initialPromptId: `new-session:${creationId}`,
      model: sendsLegacyControl(context.execution, 'model', modelTouched.current) ? context.modelOverride : undefined,
      thinking: sendsLegacyControl(context.execution, 'thinking', effortTouched.current) && context.effectiveEffort !== '' ? context.effectiveEffort : undefined,
      permissionMode: sendsLegacyControl(context.execution, 'permission_mode', permissionTouched.current) ? context.permissionMode : undefined,
      planMode: context.planMode,
      goalObjective: handoff.goalObjectiveOverride ?? context.goalObjective,
      appendTiming: readSettings().defaultAppendTiming,
      ephemeral: context.ephemeral,
      personaGreetingReply: handoff.initialPrompt !== undefined && hasGreeting(context.persona) ? true : undefined,
      execution: context.execution,
    };
    handoff = { ...frozenHandoff, sshHosts: retry?.sshHosts ?? handoff.sshHosts };

    const intent: CreationWait = { cancelled: false };
    const stoppedWaiting = new Promise<void>((resolve) => { intent.stopWaiting = resolve; });
    creationIntent.current = intent;
    const submittedDraft = draftRef.current;
    if (trimmedCwd === '') {
      const explicitId = (context.workspaceId !== '' && context.workspaceId !== AUTO_WORKSPACE_ID) ? context.workspaceId : undefined;
      setWorkspaceId(explicitId ?? context.effectiveWorkspace?.id ?? AUTO_WORKSPACE_ID);
    }
    setBusy(true);
    setCreationPending(true);
    setCreationNotice(null);
    setError(null);
    let outcome: PersistedCreationIntent | undefined = {
      ...retry, creationId, sessionId: targetSessionId, bodyKey: retry?.bodyKey ?? bodyKey, body, handoff: frozenHandoff,
      sshHosts: handoff.sshHosts, status: retry?.status === 'accepted' ? 'accepted' : 'unknown',
    };
    const saveOutcome = () => {
      if (intentScope.active && createdForRetry.current?.creationId !== creationId) {
        if (outcome !== undefined) writePersistedCreationIntent(`${scopeIntentKey}:previous:${creationId}`, outcome, intentScope.storage);
        return;
      }
      const saved = readPersistedCreationIntent(scopeIntentKey, intentScope.storage);
      if (saved !== undefined && (saved.creationId !== creationId || (saved.status === 'accepted' && outcome?.status !== 'accepted'))) return;
      if (!intentScope.active && saved?.creationId !== creationId) return;
      if (outcome === undefined) clearPersistedCreationIntent(scopeIntentKey, intentScope.storage);
      else writePersistedCreationIntent(scopeIntentKey, outcome, intentScope.storage);
      if (intentScope.active) createdForRetry.current = outcome;
    };
    createdForRetry.current = outcome;
    flushDrafts();
    writePersistedCreationIntent(scopeIntentKey, {
      ...outcome,
      status: outcome.status === 'accepted' ? 'accepted' : 'pending',
    }, intentScope.storage);

    const creation = (retry !== undefined && retry.status === 'accepted')
      ? Promise.resolve({ id: retry.sessionId })
      : client.createSession(body);
    const operation = creation
      .then(async (session) => {
        outcome = { ...outcome!, sessionId: session.id, status: 'accepted' };
        saveOutcome();
        void queryClient.invalidateQueries({ queryKey: ['workspaces'] });
        void queryClient.invalidateQueries({ queryKey: ['sessions'] });
        invalidatePersonaSessionLists(queryClient);
        if (!intentScope.active || createdForRetry.current?.creationId !== creationId) return;
        setCreatedSessionId(session.id);
        if (intent.cancelled) {
          setCreationNotice(noticeForIntent(outcome));
          return;
        }
        // Hosts preselected on /new become session resources before anything
        // is sent: the real PUT lands first, and a failure here aborts the
        // navigation instead of delivering a first message that believes it
        // has hosts the session does not have.
        for (const host of handoff.sshHosts ?? []) {
          if (intent.cancelled) return;
          try {
            await sshApi(client).addSessionHost(session.id, host.id);
          } catch (error: unknown) {
            pushToast({
              tone: 'error',
              text: t('composer.ssh.addFailed', { name: host.name, detail: errorText(locale, error) }),
            });
            throw error;
          }
        }
        if (intent.cancelled) return;
        await applyPendingNewSessionCapabilities(client, session.id, { scopeId, spaceKey, connectionId, draftKey });
        if (intent.cancelled) return;

        // Persist the first prompt or skill into the new session's own draft before clearing /new,
        // so that if activation, navigation, or target mounting stalls and the user refreshes,
        // SessionView can safely recover the initial prompt and attachments from Draft(session.id).
        const recoveryText = handoff.initialSkill !== undefined
          ? (handoff.initialSkill.userInput ?? `/${handoff.initialSkill.name}${handoff.initialSkill.args === '' ? '' : ` ${handoff.initialSkill.args}`}`)
          : handoff.initialPrompt === undefined
            ? undefined
            : stripThreadRefContext(handoff.initialPrompt, handoff.initialPresentation);
        const sessionDraftKey = qualifyPlaceDraftKey(scopeId, session.id);
        if (recoveryText !== undefined && recoveryText !== '') {
          writeDraft(sessionDraftKey, recoveryText);
          flushDrafts();
        }
        const effectiveAttachments = handoff.initialSkill?.attachments ?? handoff.initialAttachments;
        writeComposerState(sessionDraftKey, {
          attachments: effectiveAttachments ?? [],
          annotations: [],
          permissionMode: frozenHandoff.permissionMode,
          planMode: frozenHandoff.planMode,
          planGate: undefined,
          goalObjective: frozenHandoff.goalObjective,
          modelOverride: frozenHandoff.model,
          effortOverride: frozenHandoff.thinking,
          execution: frozenHandoff.execution,
        });
        if (readFirstSessionMessage(scopeId, session.id) === undefined) {
          writeFirstSessionMessage(scopeId, session.id, { message: frozenHandoff, status: 'ready' }, intentScope.storage);
        }

        // Creation already confirmed this target in this connection scope.
        // Let the route mount immediately while its guard revalidates it.
        queryClient.setQueryData(['space-view-target', scopeId, 'session', session.id], true);
        queryClient.setQueryData(['session', session.id], session);
        const targetPath = placeSessionPath(scopeId, session.id);
        const navigateToSession = (onCancel: () => void) => navigate(targetPath, {
          state: {
            createdSession: { id: session.id, scopeId },
            ...frozenHandoff,
          },
          replace: false,
        }, onCancel);
        const navigated = await new Promise<boolean>((resolve, reject) => {
          let settled = false;
          let unsubscribe: (() => void) | undefined;
          const cleanup = () => { unsubscribe?.(); intent.stopWaiting = undefined; };
          const finish = (accepted: boolean) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(accepted);
          };
          const fail = (cause: unknown) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(cause);
          };
          const atTarget = () => router?.state.location.pathname === targetPath && router.state.navigation.state === 'idle';
          if (router !== undefined) {
            unsubscribe = router.subscribe(() => { if (atTarget()) finish(true); });
            intent.stopWaiting = () => { finish(atTarget()); };
          }
          try {
            runNewSessionHandoff({
              text: handoff.initialPrompt,
              presentation: handoff.initialPresentation,
              navigate: () => {
                if (intent.cancelled) { finish(false); return; }
                void Promise.resolve().then(() => navigateToSession(() => { finish(false); })).then(() => {
                  // A blocked data-router navigation can resolve without leaving /new.
                  if (router === undefined || atTarget()) finish(true);
                }, fail);
              },
            });
          } catch (error) { fail(error); }
        });
        if (!navigated) {
          if (intentScope.active) {
            setBusy(false);
            setCreationNotice(noticeForIntent(outcome));
          }
          return;
        }
        if (readDraft(draftKey) === submittedDraft) writeDraft(draftKey, '');
        clearPersistedCreationIntent(scopeIntentKey, intentScope.storage);
        clearScopedNewSessionDraft(draftScopeId, intentScope.storage);
        if (intentScope.active) createdForRetry.current = undefined;
      })
      .catch((error: unknown) => {
        const message = errorText(locale, error);
        if (outcome?.status === 'accepted') {
          // A later SSH, capability or navigation failure cannot undo creation.
          outcome = { ...outcome, error: message };
        } else if (isConflictCreationError(error)) {
          const details = error instanceof ApiError ? (error.details as { reason?: string } | undefined) : undefined;
          outcome = { ...outcome!, status: 'conflict', reason: details?.reason, error: message };
        } else if (isUnknownCreationError(error)) {
          const details = error instanceof ApiError ? (error.details as { session_id?: string; evidence?: string } | undefined) : undefined;
          outcome = {
            ...outcome!, sessionId: details?.session_id ?? targetSessionId,
            status: 'unknown', evidence: details?.evidence, error: message,
          };
        } else {
          // A failed replay does not resolve the earlier unconfirmed outcome.
          outcome = retry === undefined ? undefined : { ...retry, error: message };
        }
        saveOutcome();
        if (!intentScope.active || (createdForRetry.current !== undefined && createdForRetry.current.creationId !== creationId)) return;
        setBusy(false);
        setError(message);
        setCreatedSessionId(outcome?.status === 'accepted' || outcome?.status === 'unknown' ? outcome.sessionId : undefined);
        setCreationNotice(noticeForIntent(outcome));
      })
      .finally(() => {
        if (!intentScope.active || creationIntent.current !== intent) return;
        creationIntent.current = undefined;
        setCreationPending(false);
        setBusy(false);
        if (intent.cancelled) setCreationNotice(noticeForIntent(createdForRetry.current));
      });
    return Promise.race([operation, stoppedWaiting]);
  }, [checkCreation, client, connectionId, draftKey, draftScopeId, intentScope, locale, router, scopeId, scopeIntentKey, spaceKey, sshLabel, navigate, noticeForIntent, queryClient, t]);
  creationActions.current.resume = (openOnly) => {
    const retry = createdForRetry.current;
    if (retry === undefined) return;
    return createThenNavigate({ ...retry.handoff, sshHosts: retry.sshHosts }, { openOnly });
  };
  const retryCreation = useCallback(async () => {
    const pending = createdForRetry.current;
    if (pending === undefined) return;
    const receipt = pending.status === 'accepted' ? pending : await checkCreation();
    if (!intentScope.active || receipt === undefined) return;
    if (receipt.status === 'accepted' || receipt.evidence === 'missing') return creationActions.current.resume();
  }, [checkCreation, intentScope]);
  const startNewCreation = useCallback(() => {
    if (creationIntent.current !== undefined) return;
    const previous = createdForRetry.current;
    // Only an unconfirmed attempt is worth restoring later. An accepted one
    // already exists as a session; keeping it as "previous" left a permanent
    // restore entry after the conversation had been opened.
    if (previous !== undefined && previous.status !== 'accepted') {
      writePersistedCreationIntent(`${scopeIntentKey}:previous:${previous.creationId}`, previous, intentScope.storage);
      writePersistedCreationIntent(`${scopeIntentKey}:previous`, previous, intentScope.storage);
      setHasPreviousCreation(true);
    }
    dismissCreationIntent();
  }, [dismissCreationIntent, intentScope, scopeIntentKey]);
  const restorePreviousCreation = useCallback(() => {
    if (creationIntent.current !== undefined) return;
    const archived = readPersistedCreationIntent(`${scopeIntentKey}:previous`, intentScope.storage);
    if (archived === undefined) return;
    const previous = readPersistedCreationIntent(`${scopeIntentKey}:previous:${archived.creationId}`, intentScope.storage) ?? archived;
    const current = createdForRetry.current;
    if (current !== undefined) writePersistedCreationIntent(`${scopeIntentKey}:previous`, current, intentScope.storage);
    else clearPersistedCreationIntent(`${scopeIntentKey}:previous`, intentScope.storage);
    writePersistedCreationIntent(scopeIntentKey, previous, intentScope.storage);
    createdForRetry.current = previous;
    setHasPreviousCreation(current !== undefined);
    setCreatedSessionId(previous.status === 'accepted' || previous.status === 'unknown' ? previous.sessionId : undefined);
    setCreationNotice(noticeForIntent(previous));
    setError(previous.error ?? null);
  }, [intentScope, noticeForIntent, scopeIntentKey]);

  const send = useCallback((
    text: string,
    composerAttachments: readonly ComposerAttachment[],
    options?: {
      readonly goalObjective?: string;
      readonly presentation?: import('@kiki/transcript').TextPresentation;
      readonly skills?: readonly PromptSkillActivation[];
    },
  ) => {
    if (buildPromptContent(text, composerAttachments, options?.presentation) === null) return;
    if (options?.goalObjective !== undefined) setGoalObjective(options.goalObjective);
    return createThenNavigate({
      initialPrompt: text,
      initialPresentation: options?.presentation,
      initialAttachments: withoutSsh(composerAttachments),
      initialSkills: options?.skills,
      sshHosts: sshOf(composerAttachments),
      goalObjectiveOverride: options?.goalObjective,
    });
  }, [createThenNavigate]);

  const activateSkill = useCallback((
    name: string,
    args: string,
    composerAttachments: readonly ComposerAttachment[],
    userInput?: string,
  ) => {
    return createThenNavigate({
      initialSkill: { name, args, attachments: withoutSsh(composerAttachments), userInput },
      sshHosts: sshOf(composerAttachments),
    });
  }, [createThenNavigate]);

  const beginProfileCatalogTransition = useCallback(() => {
    profileCatalogTransitionRef.current = true;
    setProfileCatalogTransitionPending(true);
  }, []);
  const selectWorkspace = useCallback((nextId: string) => {
    if (nextId === workspaceId && (nextId === '' || cwd === '')) return;
    beginProfileCatalogTransition();
    setWorkspaceId(nextId);
    if (nextId !== '') setCwd('');
  }, [beginProfileCatalogTransition, cwd, workspaceId]);
  const updateCwd = useCallback((nextCwd: string) => {
    if (nextCwd === cwd) return;
    beginProfileCatalogTransition();
    setCwd(nextCwd);
  }, [beginProfileCatalogTransition, cwd]);

  /**
   * Native folder picker (desktop only). A picked folder lands in the cwd
   * field rather than creating a workspace up front: the session's own
   * creation registers it, so cancelling out of /new leaves no debris.
   */
  const browseForWorkspace = useCallback(async () => {
    try {
      const picked = await host.pickDirectory?.();
      if (picked === undefined || picked === null) return;
      beginProfileCatalogTransition();
      setWorkspaceId('');
      setCwd(picked);
      setError(null);
    } catch (error: unknown) {
      setError(error instanceof Error ? error.message : String(error));
    }
  }, [beginProfileCatalogTransition, host]);

  const personaSelectionRef = useRef(0);
  const clearPersonaSelection = useCallback(() => {
    personaSelectionRef.current += 1;
    setSelectedPersonaId(undefined);
    setPersonaState(undefined);
    setPersonaPending(false);
    modelOverrideFromPersona.current = false;
    effortOverrideFromPersona.current = false;
    setDismissedPersonaSource(personaPrefillSource);
    setError(null);
  }, [personaPrefillSource]);

  const setAgentProfile = useCallback((name: string) => {
    const items = agentProfilesQuery.data?.items;
    if (items === undefined) return;
    const profile = items.find((item) => item.name === name && item.main === true && !item.disabled);
    if (profile === undefined) return;
    clearPersonaSelection();
    applyAgentProfile(items, profile.name);
  }, [agentProfilesQuery.data, applyAgentProfile, clearPersonaSelection]);

  /**
   * The draft's engine. A bare external engine keeps its own model, effort and
   * approval mode, so the picks made under a previous profile are dropped
   * rather than carried into a run the user chose as-is; a new engine's
   * profile brings that profile's own pins.
   */
  const setExecution = useCallback((next: ExecutionChoice) => {
    clearPersonaSelection();
    setExecutionState(next);
    const profileChanged = next.profile !== agentProfile || selectedPersonaId !== undefined;
    if (next.profile === undefined) {
      if (next.executor !== execution.executor) {
        setModelOverrideState(undefined);
        if (next.profile_file === undefined || !effortTouched.current) setEffortOverrideState(undefined);
        if (next.profile_file === undefined) effortTouched.current = false;
      }
      modelOverrideFromPersona.current = false;
      effortOverrideFromPersona.current = false;
      modelOverrideFromProfile.current = next.profile_file !== undefined;
      effortOverrideFromProfile.current = !effortTouched.current && next.profile_file !== undefined;
    } else if (profileChanged) {
      applyAgentProfile(agentProfilesQuery.data?.items ?? [], next.profile, next.executor);
    } else {
      const items = agentProfilesQuery.data?.items ?? [];
      const selected = items.find((item) => item.name === next.profile);
      const isTargetExecutor = (selected?.executor || NATIVE_EXECUTOR) === next.executor;
      if (!isTargetExecutor) {
        if (modelOverrideFromProfile.current) {
          modelOverrideFromProfile.current = false;
          setModelOverrideState(undefined);
        }
        if (effortOverrideFromProfile.current) {
          effortOverrideFromProfile.current = false;
          setEffortOverrideState(undefined);
        }
      }
    }
    setAgentProfileState(next.profile ?? DEFAULT_AGENT_PROFILE);
    setSelectionRevision((value) => value + 1);
  }, [agentProfilesQuery.data, agentProfile, applyAgentProfile, clearPersonaSelection, execution.executor, selectedPersonaId]);

  /**
   * Bind (or clear) a persona. Its profile becomes the draft's profile so the
   * catalog check and capability panel describe what will run, and its model
   * and effort pins replace the composer's model and effort, exactly like
   * picking a pinned profile. Clearing drops back to the default profile.
   */
  const applyPersona = useCallback((snapshot: PersonaSnapshot | undefined, choices?: { model: number; effort: number }) => {
    const items = agentProfilesQuery.data?.items ?? [];
    setPersonaState(snapshot);
    if (snapshot === undefined) {
      applyAgentProfile(items, DEFAULT_AGENT_PROFILE);
      return;
    }
    const definition = snapshot.definition;
    const profile = definition.profile ?? DEFAULT_AGENT_PROFILE;
    setExecutionState({ executor: NATIVE_EXECUTOR, profile, profile_file: undefined, overrides: undefined });
    const defaults = composerDefaultsForProfile(items, profile);
    setAgentProfileState(profile);
    // Persona pins preview the effective values without becoming explicit
    // request overrides. Unpinned values continue following the profile.
    if (choices === undefined || choices.model === modelChoiceRevision.current) {
      modelOverrideFromPersona.current = definition.modelAlias !== undefined;
      modelOverrideFromProfile.current = definition.modelAlias === undefined;
      setModelOverrideState(definition.modelAlias ?? defaults.model);
    }
    if (!effortTouched.current && (choices === undefined || choices.effort === effortChoiceRevision.current)) {
      effortOverrideFromPersona.current = definition.thinkingEffort !== undefined;
      effortOverrideFromProfile.current = definition.thinkingEffort === undefined;
      setEffortOverrideState(definition.thinkingEffort ?? defaults.thinking);
    }
    setSelectionRevision((value) => value + 1);
  }, [agentProfilesQuery.data, applyAgentProfile]);

  // A persona read that lands after a newer pick has committed must not speak
  // for the newer pick: two slower/faster round trips are not a user's order.
  const selectPersona = useCallback((id: string | undefined) => {
    if (id === undefined) {
      clearPersonaSelection();
      applyPersona(undefined);
      return;
    }
    setDismissedPersonaSource(undefined);
    setSelectedPersonaId(id);
    const token = personaSelectionRef.current + 1;
    personaSelectionRef.current = token;
    const choices = { model: modelChoiceRevision.current, effort: effortChoiceRevision.current };
    setPersonaPending(true);
    setError(null);
    void client.getPersona(id)
      .then((snapshot) => { if (personaSelectionRef.current === token) applyPersona(snapshot, choices); })
      .catch((error: unknown) => {
        if (personaSelectionRef.current !== token) return;
        setPersonaState(undefined);
        setError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => { if (personaSelectionRef.current === token) setPersonaPending(false); });
  }, [applyPersona, clearPersonaSelection, client]);

  // `?persona=` from the Personas page's "Start a chat" — applied immediately by ID
  const initialPersonaRef = useRef(restoredPersona);
  useEffect(() => {
    const id = initialPersonaRef.current;
    if (id === undefined) return;
    initialPersonaRef.current = undefined;
    selectPersona(id);
  }, [selectPersona]);

  return {
    persona,
    selectedPersonaId,
    personaPending,
    selectPersona,
    /** Set when this draft is one persona's daily conversation. */
    dailyPersonaId,
    /** Its name, for the hero's identity line and the workspace chip's auto label. */
    dailyPersonaName: dailyPersonaId !== undefined && persona?.definition.id === dailyPersonaId ? persona.definition.name : undefined,
    draft,
    attachments,
    busy,
    creationPending,
    creationNotice,
    createdSessionId,
    openCreatedSession,
    checkCreation,
    checkingCreation,
    retryCreation,
    startNewCreation,
    hasPreviousCreation,
    restorePreviousCreation,
    dismissCreationIntent,
    hasCreationIntent: createdForRetry.current !== undefined,
    cancelCreation,
    selectionReady,
    targetReady,
    error,
    workspaceId,
    cwd,
    permissionMode: effectivePermissionMode,
    planMode,
    goalObjective,
    modelOverride,
    agentProfile,
    execution,
    setExecution,
    workspaces,
    workspacesLoading,
    workspacesFailed,
    /** The server's own message, for the failure row instead of a generic one. */
    workspacesError,
    retryWorkspaces,
    effectiveWorkspace,
    autoWorkspace,
    worktreeAvailability,
    worktreeRequested,
    setWorktreeRequested,
    ephemeral,
    setEphemeral,
    privateSession,
    setPrivateSession,
    agentProfileCatalogMode,
    agentProfileCatalogPending,
    needsProviderSetup: providerSetupNeeded,
    sshLabel,
    canBrowseForWorkspace: sshLabel === null && host.pickDirectory !== undefined,
    browseForWorkspace,
    serverDefaultModel,
    inheritedDefault,
    modelSource,
    supportedEfforts,
    effectiveEffort,
    updateDraft,
    setAttachments,
    selectWorkspace,
    setCwd: updateCwd,
    setPermissionMode,
    setPlanMode,
    setGoalObjective,
    setModelOverride,
    setAgentProfile,
    setEffortOverride,
    send,
    activateSkill,
  };
}

export type NewSessionDraftState = ReturnType<typeof useNewSessionDraft>;

/**
 * The workspace select + free-text cwd pair, shared by the /new hero chip's
 * popover.
 */
export function WorkspacePickerFields({ state }: { state: NewSessionDraftState }) {
  const { t } = useI18n();
  const [cwdBlurred, setCwdBlurred] = useState(false);
  const trimmedCwd = state.cwd.trim();
  const cwdInvalid = trimmedCwd !== '' && (state.sshLabel === null ? !isAbsoluteCwdPath(trimmedCwd) : !isAbsoluteRemoteCwdPath(trimmedCwd));
  const workspaceOptions: readonly SearchableSelectOption[] = useMemo(
    () => [
      {
        value: AUTO_WORKSPACE_ID,
        label: t('new.autoWorkspace'),
        description: t('new.autoWorkspaceHint'),
      },
      ...sortWorkspacesByPinnedThenRecency(state.workspaces).map((workspace) => ({
        value: workspace.id,
        // A workspace kiki created for itself keeps the automatic label here
        // too: the name it was filed under is an internal handle, and the row
        // is the user's chance to see what they are about to work in.
        label: isAutoCreatedWorkspace(workspace) ? t('new.autoWorkspace') : workspace.name,
        hint: workspace.root,
        title: workspace.name,
      })),
    ],
    [state.workspaces, t],
  );

  // First run has no registered folders, but automatic allocation remains available.
  const firstRun = !state.workspacesLoading && state.workspacesError === null && state.workspaces.length === 0;

  return (
    <div className="flex flex-col gap-2">
      <p className="text-[12px] font-normal text-ink-soft">
        {state.sshLabel === null ? t('connect.localScope') : `${t('connect.remoteScope')} · ${state.sshLabel}`}
      </p>
      {state.sshLabel !== null ? <p className="text-[11px] text-ink-soft">{t('connect.sshRemotePathHint')}</p> : null}
      {state.workspacesFailed ? (
        <div role="alert" data-new-workspace-failure className="flex flex-wrap items-center gap-2 text-[11.5px] leading-relaxed text-danger">
          <span>{state.workspacesError ?? t('new.workspacesFailed')}</span>
          <button
            type="button"
            data-new-workspace-retry
            onClick={() => { state.retryWorkspaces(); }}
            className="shrink-0 rounded-md border border-hairline bg-paper px-2 py-0.5 text-[11.5px] text-ink transition-colors hover:border-hairline-strong hover:text-ink focus-visible:border-selected-ink"
          >
            {t('common.retry')}
          </button>
        </div>
      ) : null}
      {firstRun ? (
        <p className="text-[11.5px] leading-relaxed text-ink-soft">{t('new.firstRunHint')}</p>
      ) : null}
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <label htmlFor="new-workspace-select" className="shrink-0 text-[11px] font-normal text-ink-soft">{t('new.workspace')}</label>
          <div className="min-w-0 flex-1">
            <SearchableSelect
              id="new-workspace-select"
              options={workspaceOptions}
              value={state.workspaceId !== '' ? state.workspaceId : (state.effectiveWorkspace?.id ?? (state.autoWorkspace ? AUTO_WORKSPACE_ID : ''))}
              emptyText={t('hero.chooseWorkspace')}
              onChange={(nextId) => { state.selectWorkspace(nextId); }}
              disabled={state.workspacesLoading}
              ariaLabel={t('new.workspace')}
              buttonClassName="flex w-full min-w-0 items-center justify-between gap-1.5 rounded-md border border-hairline bg-paper px-2 py-1 text-[12px] text-ink outline-none transition-colors hover:border-hairline-strong focus:border-selected-ink disabled:cursor-not-allowed disabled:bg-hairline/20 disabled:text-ink-faint"
            />
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="shrink-0 text-[11px] text-ink-faint">{t('new.or')}</span>
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <input
              type="text"
              value={state.cwd}
              onChange={(event) => { state.setCwd(event.target.value); }}
              onBlur={() => { setCwdBlurred(true); }}
              aria-label={t('new.cwdAria')}
              aria-invalid={cwdBlurred && cwdInvalid ? true : undefined}
              placeholder={state.sshLabel === null ? t('new.cwdPlaceholder') : '/home/dev/project'}
              className={`min-w-0 w-full flex-1 rounded-md border bg-paper px-2 py-1 font-mono text-[11.5px] text-ink outline-none placeholder:text-ink-faint focus:border-selected-ink ${
                cwdBlurred && cwdInvalid ? 'border-danger' : 'border-hairline'
              }`}
            />
            {state.canBrowseForWorkspace ? (
              <button
                type="button"
                data-new-browse
                aria-label={t('new.browse')}
                title={t('new.browse')}
                onClick={() => { void state.browseForWorkspace(); }}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-hairline bg-paper text-ink-soft transition-colors hover:border-hairline-strong hover:text-ink focus-visible:border-selected-ink focus-visible:outline-none"
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden className="shrink-0 text-current">
                  <path
                    d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.6a1.5 1.5 0 0 1 1.2.6l1 1.33a1.5 1.5 0 0 0 1.2.6h3A1.5 1.5 0 0 1 14 7v4.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5v-7Z"
                    stroke="currentColor"
                    strokeWidth="1.2"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            ) : null}
          </div>
        </div>
        {cwdBlurred && cwdInvalid ? (
          <p role="alert" className="text-[10.5px] text-danger">
            {t(state.sshLabel === null ? 'new.cwdInvalid' : 'connect.sshCwdInvalid')}
          </p>
        ) : null}
      </div>
      {state.workspacesError !== null ? (
        <div role="alert" className="text-[12px] text-danger">
          <p>{t('new.workspaceLoadFailed', { detail: state.workspacesError })}</p>
          <button type="button" onClick={state.retryWorkspaces} className="mt-1 rounded px-1 py-0.5 font-normal underline underline-offset-2 focus-visible:ring-2 focus-visible:ring-selected-ink/40">{t('common.retry')}</button>
        </div>
      ) : null}
      {state.autoWorkspace && !firstRun ? (
        <p className="text-[11px] leading-relaxed text-ink-faint">{t('new.autoWorkspaceHint')}</p>
      ) : null}
    </div>
  );
}
