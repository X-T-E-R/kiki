/**
 * Connection context — owns the REST client + the single shared WebSocket for
 * a (server URL, token) pair.
 *
 * Config sources, in priority order:
 *   1. the Tauri-owned desktop backend (memory-only credentials)
 *   2. deep link `?server=&token=` query params (`?url=` is also honored, but
 *      Vite's dev server 403s document requests carrying a `url` query key —
 *      its asset-import convention — so `server` is the dev-safe alias; `url`
 *      still works when the build is served by a plain static host)
 *   3. `#token=` URL fragment (token-only handoff; URL stays as-is)
 *   4. localStorage `kiki.connection` from a previous explicit connect
 * Manual connects persist to localStorage; deep links do too (they are an
 * explicit handoff). `disconnect()` clears storage and returns to the connect
 * screen.
 */

import {
  createContext,
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';

import type { Klient, TerminalFacade, TerminalConnectionStatus as WsStatus } from '@kiki/klient';
import type { MetaResponse, Session } from '@kiki/protocol';
import { isSessionLockedError } from '@kiki/session-core/transport';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { ConnectScreen, type WebLinkProblem } from '../components/ConnectScreen';
import { useHost } from '../host';
import { isDesktopHost } from '../host/host';
import { isLocalOwnerRequiredError, isPeerConnectionSource } from '../lib/peerAccess';
import { translate, type I18nKey, type I18nParams } from '@kiki/session-core/i18n';
import { interactiveInputRemainingMs, type SessionController } from '@kiki/session-core/session';
import { mergeSessionWorkChanged, patchSessionWorkChanged, type SessionListData, type SessionWorkChangedPatch } from '@kiki/session-core/sessions';
import {
  settingsServerSnapshot,
  settingsSnapshot,
  subscribeSettings,
} from '@kiki/session-core/settings';
import { isVscodeWebview } from '../host/detect';
import { useI18n } from '../i18n';
import {
  clearAppShellCredentialState,
  installAppShellCredentialListener,
  isEmbeddedAndroidHost,
  readAdoptedShellCredential,
} from '../lib/appShell';
import { API_CODES, ApiError, createRemoteSpaceClient, KikiClient } from '../lib/client';
import { portableSpaceKeys } from '../lib/portableSpaces';
import { remoteConnectionKeys } from '../lib/remoteConnections';
import { threadBridgeKeys } from '../lib/threadBridges';
import { subscribeUsageFreshness } from '../lib/usageFreshness';
import { subscribePluginFreshness } from '../lib/pluginFreshness';
import { subscribePersonaFreshness } from '../lib/personaFreshness';
import {
  clearStoredConfig,
  isValidConnectionUrl,
  readDeepLinkConfig,
  readStoredConfig,
  scrubConnectionUrl,
  selectInitialConnection,
  writeStoredConfig,
  type ConnectionConfig,
  type ConnectionSelection,
} from './connectionConfig';
import {
  normalizeDesktopFailure,
  DesktopConnectionFailure,
  type DesktopBootStatus,
  type DesktopFailureInfo,
  type DesktopRecovery,
} from './desktopConnection';
import { watchPageLifecycle } from './connectionDiagnostics';
import { createScopeConnectionAdapter } from '../lib/navScopeConnection';
import type { NavScopeIdentity } from '../lib/navHistory';
import { pendingScopeReloadScope, requestScopeNavigation, type ScopeConnectionAdapter } from '../lib/navScope';
import { activeSpace, configureSpaceStorage, parseActiveSpacePayload, type ActiveSpace } from '../lib/spaceStorage';
import {
  claimWebCookie as askForWebCookie,
  resetWebAccessBootstrap,
  webAccessBootstrap,
  webEntryProblemFor,
  type WebAccessBootstrap,
} from '../lib/webAccess';
import { prefetchBootMeta, takePrefetchedMeta } from '../lib/bootMetaPrefetch';

export type { ConnectionConfig } from './connectionConfig';

/**
 * Connect-screen error: client-authored text carries a dictionary key so it
 * re-renders in the active locale; server/envelope text passes through raw.
 */
type ConnectError =
  | { readonly kind: 'key'; readonly key: I18nKey; readonly params?: I18nParams }
  | { readonly kind: 'raw'; readonly text: string };

/** Strip credentials from the address bar once they have been consumed. */
function scrubUrl(): void {
  const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  const scrubbedUrl = scrubConnectionUrl(window.location);
  if (scrubbedUrl !== currentUrl) {
    try {
      window.history.replaceState(window.history.state, '', scrubbedUrl);
    } catch {
      // Connection still succeeds when history mutation is unavailable.
    }
  }
}

export function handleGlobalConnectionFrame(
  frame: { readonly type: string },
  queryClient: Pick<QueryClient, 'invalidateQueries'>,
): boolean {
  if (frame.type === 'event.remote_connections.changed') {
    void queryClient.invalidateQueries({ queryKey: remoteConnectionKeys.all });
    void queryClient.invalidateQueries({ queryKey: threadBridgeKeys.all });
    return true;
  }
  if (frame.type === 'event.portable_spaces.changed') {
    void queryClient.invalidateQueries({ queryKey: portableSpaceKeys.all });
    return true;
  }
  if (frame.type === 'event.plugin.changed') {
    void queryClient.invalidateQueries({ queryKey: ['models'] });
    void queryClient.invalidateQueries({ queryKey: ['providers'] });
    void queryClient.invalidateQueries({ queryKey: ['provider-quotas'] });
    return true;
  }
  if (frame.type !== 'event.model_catalog.changed') return false;
  void queryClient.invalidateQueries({ queryKey: ['auth'] });
  void queryClient.invalidateQueries({ queryKey: ['models'] });
  void queryClient.invalidateQueries({ queryKey: ['providers'] });
  void queryClient.invalidateQueries({ queryKey: ['model-entity'] });
  void queryClient.invalidateQueries({ queryKey: ['provider-entity'] });
  void queryClient.invalidateQueries({ queryKey: ['discovered-models'] });
  void queryClient.invalidateQueries({ queryKey: ['provider-quotas'] });
  return true;
}

export function refreshSessionAttention(queryClient: Pick<QueryClient, 'invalidateQueries'>, sessionId: string): void {
  void queryClient.invalidateQueries({ queryKey: ['sessions'] });
  void queryClient.invalidateQueries({ queryKey: ['rooms'] });
  void queryClient.invalidateQueries({ queryKey: ['activity-prompts', sessionId] });
  void queryClient.invalidateQueries({ queryKey: ['activity-tasks', sessionId] });
}

export interface ConnectionValue {
  readonly connectionId: string | null;
  /**
   * Which kind of connection this window is holding. `connectionId` names a
   * remote space and is null for everything local, so a surface that needs to
   * tell "a browser signed in through a web link" from "the owner on this
   * machine" has to read this, not that.
   */
  readonly connectionSource: ConnectionSelection['source'] | null;
  readonly spaceKey: string;
  /** The local home's space key even while viewing a remote space. */
  readonly localSpaceKey?: string;
  /** The local home's scope ID (e.g. 'local' on desktop, 'direct:<url>' on web) even while viewing a remote space. */
  readonly localScopeId?: string;
  /** The local Kiki server's own `server_home_id`, preserved inside PlaceClientProvider. */
  readonly localServerHomeId?: string;
  readonly scopeId: string;
  readonly connectionRef?: string;
  readonly sshLabel: string | null;
  readonly activateSshProfile: (id: string, token: string) => Promise<void>;
  readonly activateLocal: () => void;
  readonly restoreLocal: (signal?: AbortSignal) => Promise<void>;
  readonly scopeAdapter: ScopeConnectionAdapter;
  readonly hasRetainedSession?: (sessionId: string) => boolean;
  readonly needsScopeReload: boolean;
  readonly clearScopeReload?: () => void;
  readonly config: ConnectionConfig;
  readonly client: KikiClient;
  /** Desktop control connection, retained independently of the active SSH session. */
  readonly localClient: KikiClient | null;
  readonly klient: Klient;
  readonly socket: TerminalFacade;
  readonly meta: MetaResponse;
  readonly wsStatus: WsStatus;
  readonly wsBannerSuppressed?: boolean;
  readonly recovery?: DesktopRecovery;
  readonly nudge?: () => void;
  readonly disconnect: () => void;
  /**
   * Point the app at another (server, token) pair from inside a connected
   * session — the settings connection editor's path. Persists like a manual
   * connect; a failed /meta lands on the connect screen with the error.
   */
  readonly applyConnection: (next: ConnectionConfig) => void;
}

export interface ControllerLease {
  readonly controller: SessionController;
  /** Initial open or cache resume has settled; failures remain in the controller's load state. */
  readonly ready: Promise<void>;
  /** Idempotent; the last lease closes and unregisters its controller. */
  release(): void;
}

export interface ControllerRegistry {
  add(controller: SessionController): void;
  delete(controller: SessionController): void;
  /**
   * Share by connection identity (e.g. KikiClient) and session; factory returns a fresh, unopened controller.
   * Set route focus before opening or resuming. Omitted focus leaves the controller's demand unchanged.
   * Lease ownership is separate from legacy add/delete; never borrow an externally owned controller.
   */
  acquire(sessionId: string, connectionScope: object, createController: () => SessionController, focusedAgentId?: string): ControllerLease;
  /**
   * Leased or parked on this connection. The live iterator omits parked views
   * so rails do not treat them as open; route admission must not treat that
   * omission as "the transcript is gone".
   */
  hasRetained(sessionId: string, connectionScope: object): boolean;
  evictScope?(connectionScope: object): void;
  [Symbol.iterator](): Iterator<SessionController>;
  subscribe(listener: () => void): () => void;
  snapshot(): number;
}

interface RetainedController {
  readonly controller: SessionController;
  ready: Promise<void>;
  references: number;
  readonly sessions: Map<string, RetainedController>;
  readonly sessionId: string;
  /** Set while no consumer holds a lease and the view is kept for a quick return. */
  parked?: ParkedView;
}

interface ParkedView {
  readonly at: number;
  readonly bytes: number;
  readonly unsubscribe: () => void;
}

/**
 * Session view cache bounds. After the windowed reset (20 turns, 64 of each
 * global entity, truncated bodies) the largest fixture's reset is ~0.95 MB of
 * JSON; its retained store with a couple of older pages is a few MB. Three
 * parked views inside 64 MiB leaves room for older-history pages without
 * letting a background tab grow the renderer heap unbounded, and matches the
 * budget in the session-switch analysis.
 */
export const VIEW_CACHE_MAX_PARKED = 3;
export const VIEW_CACHE_MAX_BYTES = 64 * 1024 * 1024;
/** A single view larger than this is never parked: it would evict everything else. */
export const VIEW_CACHE_MAX_ENTRY_BYTES = VIEW_CACHE_MAX_BYTES / 2;
export const VIEW_CACHE_TTL_MS = 5 * 60_000;
/**
 * Parked views that are running or waiting on the user keep their live
 * subscription so the work stays observable; past this many, the oldest is
 * suspended (kept, not evicted) so subscriptions stay bounded.
 */
export const VIEW_CACHE_MAX_LIVE_PARKED = 4;
const DEFAULT_MAX_SCOPE_QUERY_CLIENTS = 8;

function readConnectionPositiveIntEnv(key: string, fallback: number, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  const env = (import.meta as { readonly env?: Readonly<Record<string, unknown>> }).env;
  const raw = env?.[key];
  if (typeof raw !== 'string' || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.min(max, parsed);
}

export interface ViewCacheOptions {
  readonly maxParked?: number;
  readonly maxBytes?: number;
  readonly maxEntryBytes?: number;
  readonly ttlMs?: number;
  readonly maxLiveParked?: number;
  readonly now?: () => number;
  readonly setTimer?: (callback: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

/** A parked view that must not be evicted: work is running or waiting on the user. */
export function isProtectedView(controller: SessionController): boolean {
  const state = controller.getState();
  return state.busy || state.pendingInteraction !== 'none' ||
    state.tasks.some((task) => task.status === 'running');
}

function isParkable(controller: SessionController): boolean {
  const state = controller.getState();
  return state.loaded && state.loadError === undefined &&
    !(state.resyncFailed && state.resyncError?.retryable === false);
}

export class LiveControllerRegistry implements ControllerRegistry {
  private readonly controllers = new Set<SessionController>();
  private readonly retained = new WeakMap<object, Map<string, RetainedController>>();
  /** Parked entries in park order (oldest first); strong refs across scopes. */
  private readonly parked = new Map<RetainedController, object>();
  private readonly listeners = new Set<() => void>();
  private generation = 0;
  private readonly limits: Required<Pick<ViewCacheOptions, 'maxParked' | 'maxBytes' | 'maxEntryBytes' | 'ttlMs' | 'maxLiveParked'>>;
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private ttlTimer: unknown = null;

  constructor(options: ViewCacheOptions = {}) {
    const maxBytes = options.maxBytes ?? readConnectionPositiveIntEnv('VITE_KIKI_VIEW_CACHE_MAX_BYTES', VIEW_CACHE_MAX_BYTES, 1024 * 1024, 1024 * 1024 * 1024);
    this.limits = {
      maxParked: options.maxParked ?? readConnectionPositiveIntEnv('VITE_KIKI_VIEW_CACHE_MAX_PARKED', VIEW_CACHE_MAX_PARKED, 0, 64),
      maxBytes,
      maxEntryBytes: options.maxEntryBytes ?? Math.floor(maxBytes / 2),
      ttlMs: options.ttlMs ?? readConnectionPositiveIntEnv('VITE_KIKI_VIEW_CACHE_TTL_MS', VIEW_CACHE_TTL_MS, 1_000, 24 * 60 * 60_000),
      maxLiveParked: options.maxLiveParked ?? readConnectionPositiveIntEnv('VITE_KIKI_VIEW_CACHE_MAX_LIVE_PARKED', VIEW_CACHE_MAX_LIVE_PARKED, 0, 64),
    };
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => { clearTimeout(handle as ReturnType<typeof setTimeout>); });
  }

  acquire(sessionId: string, connectionScope: object, createController: () => SessionController, focusedAgentId?: string): ControllerLease {
    let sessions = this.retained.get(connectionScope);
    if (sessions === undefined) {
      sessions = new Map();
      this.retained.set(connectionScope, sessions);
    }
    let entry = sessions.get(sessionId);
    if (entry === undefined) {
      const controller = createController();
      if (controller.sessionId !== sessionId || this.controllers.has(controller)) {
        throw new Error('Controller factory must return a fresh controller for the requested session');
      }
      if (focusedAgentId !== undefined) controller.setFocusedAgent(focusedAgentId);
      entry = { controller, ready: controller.open(), references: 1, sessions, sessionId };
      sessions.set(sessionId, entry);
      this.add(controller);
    } else {
      if (focusedAgentId !== undefined) entry.controller.setFocusedAgent(focusedAgentId);
      if (entry.parked !== undefined) {
        // Cache hit: the retained view repaints now and catches up behind it.
        this.unpark(entry);
        (entry.controller as SessionController & { unpark?: () => void }).unpark?.();
        entry.references = 1;
        entry.ready = entry.controller.resume();
        this.add(entry.controller);
      } else {
        entry.references += 1;
      }
    }
    const acquired = entry;
    let released = false;
    return {
      controller: acquired.controller,
      ready: acquired.ready,
      release: () => {
        if (released) return;
        released = true;
        acquired.references -= 1;
        if (acquired.references > 0) return;
        if (this.park(acquired, connectionScope)) return;
        this.dispose(acquired);
      },
    };
  }

  /** Number of parked views (for diagnostics and tests). */
  get parkedCount(): number {
    return this.parked.size;
  }

  hasRetained(sessionId: string, connectionScope: object): boolean {
    if (sessionId === '') return false;
    return this.retained.get(connectionScope)?.has(sessionId) === true;
  }

  /** Close every parked view that belongs to a connection that is going away. */
  evictScope(connectionScope: object): void {
    for (const [entry, scope] of Array.from(this.parked)) {
      if (scope === connectionScope) this.dispose(entry);
    }
  }

  /** Close every parked view. */
  clearParked(): void {
    for (const entry of Array.from(this.parked.keys())) this.dispose(entry);
  }

  private park(entry: RetainedController, connectionScope: object): boolean {
    const { controller } = entry;
    if (typeof controller.getState !== 'function' || typeof controller.suspend !== 'function') return false;
    if (!isParkable(controller)) return false;
    const bytes = controller.residentBytes();
    if (bytes > this.limits.maxEntryBytes) return false;
    const unsubscribe = controller.subscribe(() => { this.onParkedChange(entry); });
    entry.parked = { at: this.now(), bytes, unsubscribe };
    this.parked.set(entry, connectionScope);
    if (!isProtectedView(controller)) controller.suspend();
    // A view kept live while parked is watched only for when its work settles
    // (`isProtectedView`: main's run state, pending interactions and running
    // tasks), all of which arrive at `turn`. Releasing the focus lease leaves
    // main on the session's `turn` lease, so the parked view stops receiving
    // and projecting every frame; `acquire` sets focus again before it is shown.
    else {
      if (typeof controller.setFocusedAgent === 'function') controller.setFocusedAgent(undefined);
      (controller as SessionController & { cancelParkedReads?: () => void }).cancelParkedReads?.();
    }
    this.delete(controller);
    this.enforceLimits();
    return true;
  }

  private unpark(entry: RetainedController): void {
    entry.parked?.unsubscribe();
    entry.parked = undefined;
    this.parked.delete(entry);
    this.scheduleTtl();
  }

  private dispose(entry: RetainedController): void {
    if (entry.parked !== undefined) this.unpark(entry);
    if (entry.sessions.get(entry.sessionId) === entry) entry.sessions.delete(entry.sessionId);
    entry.controller.close();
    this.delete(entry.controller);
  }

  /** A live parked view settled (turn ended, approval answered): it may now be suspended. */
  private onParkedChange(entry: RetainedController): void {
    const parked = entry.parked;
    if (parked === undefined || entry.controller.suspended || isProtectedView(entry.controller)) return;
    const bytes = entry.controller.residentBytes();
    if (bytes > this.limits.maxEntryBytes) {
      this.dispose(entry);
      return;
    }
    // The eviction clock starts when the view stops needing to stay live.
    const scope = this.parked.get(entry) ?? {};
    entry.parked = { ...parked, at: this.now(), bytes };
    this.parked.delete(entry);
    this.parked.set(entry, scope);
    entry.controller.suspend();
    this.enforceLimits();
  }

  private isLiveProtected(entry: RetainedController): boolean {
    return !entry.controller.suspended && isProtectedView(entry.controller);
  }

  private enforceLimits(): void {
    const now = this.now();
    // Bound live subscriptions: suspend the oldest protected views past the ceiling.
    const live = Array.from(this.parked.keys()).filter((entry) => this.isLiveProtected(entry));
    for (const entry of live.slice(0, Math.max(0, live.length - this.limits.maxLiveParked))) {
      entry.controller.suspend();
    }
    // Evict expired, then least-recently-used suspended views until within budget.
    for (const entry of Array.from(this.parked.keys())) {
      if (!this.isLiveProtected(entry) && now - (entry.parked?.at ?? now) >= this.limits.ttlMs) this.dispose(entry);
    }
    const evictable = (): RetainedController[] =>
      Array.from(this.parked.keys()).filter((entry) => !this.isLiveProtected(entry));
    let candidates = evictable();
    let bytes = candidates.reduce((sum, entry) => sum + (entry.parked?.bytes ?? 0), 0);
    while (candidates.length > 0 &&
      (candidates.length > this.limits.maxParked || bytes > this.limits.maxBytes)) {
      const oldest = candidates[0]!;
      bytes -= oldest.parked?.bytes ?? 0;
      this.dispose(oldest);
      candidates = evictable();
    }
    this.scheduleTtl();
  }

  private scheduleTtl(): void {
    if (this.ttlTimer !== null) {
      this.clearTimer(this.ttlTimer);
      this.ttlTimer = null;
    }
    let earliest = Infinity;
    for (const entry of this.parked.keys()) {
      if (this.isLiveProtected(entry)) continue;
      earliest = Math.min(earliest, (entry.parked?.at ?? 0) + this.limits.ttlMs);
    }
    if (earliest === Infinity) return;
    this.ttlTimer = this.setTimer(() => {
      this.ttlTimer = null;
      this.enforceLimits();
    }, Math.max(0, earliest - this.now()));
  }

  add(controller: SessionController): void {
    this.controllers.add(controller);
    this.emit();
  }

  delete(controller: SessionController): void {
    if (!this.controllers.delete(controller)) return;
    this.emit();
  }

  [Symbol.iterator](): Iterator<SessionController> {
    return this.controllers.values();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  snapshot(): number {
    return this.generation;
  }

  private emit(): void {
    this.generation += 1;
    for (const listener of this.listeners) listener();
  }
}

export const ConnectionContext = createContext<ConnectionValue | null>(null);
const GUI_LEASE_INTERVAL_MS = 15_000;
let guiLeaseClientSequence = 0;

export function nextGuiLeaseClientId(now = Date.now()): string {
  guiLeaseClientSequence += 1;
  return `gui-${now.toString(36)}-${guiLeaseClientSequence.toString(36)}`;
}

/**
 * Whether this window is attached to the backend its own shell resolves.
 *
 * Only `desktop` is. It is the one source whose address this window does not
 * choose and cannot keep: the shell spawns it on a fresh random port, and a
 * restart on this home moves that port. Every other source in the union is
 * somewhere the user or the host put this window on purpose, so recovering a
 * dropped socket there by re-running local discovery would move their session
 * to an address they never picked. Naming the one source instead of listing the
 * ones to exclude keeps a future source from being recovered by accident.
 */
export function isDesktopSelection(selection: ConnectionSelection | null | undefined): boolean {
  return selection?.source === 'desktop';
}

function sameDesktopEndpoint(left: ConnectionConfig, right: ConnectionConfig): boolean {
  return left.url.trim().replace(/\/+$/, '') === right.url.trim().replace(/\/+$/, '') &&
    left.token.trim() === right.token.trim();
}

function desktopIdentity(previous: MetaResponse, next: MetaResponse): 'same' | 'changed' | 'unknown' {
  for (const key of ['server_id', 'server_home_id', 'current_space_id', 'dangerous_bypass_auth', 'started_at'] as const) {
    if (previous[key] !== undefined && next[key] !== undefined && previous[key] !== next[key]) return 'changed';
  }
  if (!previous.server_id || !next.server_id || !previous.server_home_id || !next.server_home_id ||
      typeof previous.dangerous_bypass_auth !== 'boolean' || typeof next.dangerous_bypass_auth !== 'boolean' ||
      previous.current_space_id !== next.current_space_id) return 'unknown';
  return 'same';
}

export function ConnectionProvider({ children }: { children: ReactNode }) {
  const host = useHost();
  const desktopRuntime = isDesktopHost(host);
  const vscodeRuntime = isVscodeWebview();
  const embeddedAndroid = !desktopRuntime && !vscodeRuntime && isEmbeddedAndroidHost();
  const { locale, t } = useI18n();
  const scopesRef = useRef(new Map<string, QueryClient>());
  const bootScope = pendingScopeReloadScope();
  const remoteBootRef = useRef(bootScope?.scopeId.startsWith('remote:') ? bootScope : null);
  const bootLocalSpaceRef = useRef<ActiveSpace | null>((() => {
    const initial = activeSpace();
    return initial !== null && initial.homeId.startsWith('remote:') ? null : initial;
  })());
  const localSettings = useSyncExternalStore(
    subscribeSettings,
    settingsSnapshot,
    settingsServerSnapshot,
  );
  const requestTimeoutMs = localSettings.requestTimeoutSeconds * 1000;
  // A browser that just redeemed a web entry link is already signed in to this
  // origin by cookie, and that is the connection it wants. A stored `?server=`
  // from an earlier visit must not take it over: same-origin is a stronger
  // claim than anything left in localStorage, and a link handed to someone must
  // land on the Kiki that issued it.
  const [webEntry, setWebEntry] = useState<WebAccessBootstrap>(() => webAccessBootstrap());
  // A link that failed is remembered only for as long as this page lives, so a
  // reload or a later visit is a clean slate rather than a permanent dead end.
  const [webLinkProblem, setWebLinkProblem] = useState<WebLinkProblem | undefined>(
    webEntry.kind === 'failed' ? webEntryProblemFor(webEntry.reason) : undefined,
  );
  const [selection, setSelection] = useState<ConnectionSelection | null>(() => {
    if (desktopRuntime || vscodeRuntime) return null;
    if (webEntry.kind === 'signed-in') {
      clearAppShellCredentialState(window);
      return { config: { url: '', token: '' }, persist: false, source: 'web-cookie' };
    }
    const initialSelection = selectInitialConnection({
      deepLink: readDeepLinkConfig(),
      stored: readStoredConfig(),
    });
    if (
      initialSelection === null ||
      (initialSelection.source === 'stored' && !initialSelection.persist)
    ) {
      // No code in this page load. A browser that redeemed a link earlier still
      // holds the cookie, and must be recognized on a refresh or a later visit
      // rather than being asked for a token it does not have.
      void askForWebCookie((claimed) => {
        if (!claimed) return;
        const current = selectionRef.current;
        if (
          current !== null &&
          current.source !== 'app-shell' &&
          (current.source !== 'stored' || current.persist)
        ) {
          return;
        }
        clearAppShellCredentialState(window);
        connectionEpochRef.current += 1;
        setMeta(null);
        setConnectError(null);
        setSelection({ config: { url: '', token: '' }, persist: false, source: 'web-cookie' });
      });
    }
    if (initialSelection !== null) return initialSelection;
    const adoptedShellToken = readAdoptedShellCredential(window);
    if (adoptedShellToken !== null) {
      return {
        config: { url: '', token: adoptedShellToken },
        persist: false,
        source: embeddedAndroid ? 'local-detection' : 'app-shell',
        scopeId: embeddedAndroid ? 'local' : 'direct:',
      };
    }
    return null;
  });
  const config = selection?.config ?? null;
  const scopeId = selection?.scopeId ?? (desktopRuntime ? 'local' : `direct:${config?.url.trim().replace(/\/+$/, '') ?? ''}`);
  const connectionId = selection?.source === 'remote' ? selection.connectionId ?? null : null;
  const connectionSource = selection?.source ?? null;
  const spaceKey = connectionId === null ? activeSpace()?.homeId ?? 'main' : `remote:${connectionId}`;
  let queryClient = scopesRef.current.get(scopeId);
  if (queryClient !== undefined) {
    scopesRef.current.delete(scopeId);
    scopesRef.current.set(scopeId, queryClient);
  } else {
    queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: (failureCount, error) => !isSessionLockedError(error) && failureCount < 1,
          staleTime: 0,
          refetchOnWindowFocus: false,
        },
      },
    });
    scopesRef.current.set(scopeId, queryClient);
    const maxScopeClients = readConnectionPositiveIntEnv('VITE_KIKI_MAX_SCOPE_QUERY_CLIENTS', DEFAULT_MAX_SCOPE_QUERY_CLIENTS, 2, 64);
    for (const [candidateScope, candidateClient] of Array.from(scopesRef.current)) {
      if (scopesRef.current.size <= maxScopeClients) break;
      if (candidateScope === scopeId || candidateScope === 'local') continue;
      scopesRef.current.delete(candidateScope);
      candidateClient.clear();
      candidateClient.unmount();
    }
  }
  const [meta, setMeta] = useState<MetaResponse | null>(null);
  const [connectError, setConnectError] = useState<ConnectError | null>(null);
  const [desktopBoot, setDesktopBoot] = useState<DesktopBootStatus | null>(() =>
    desktopRuntime ? { stage: 'spawning', startedAtMs: Date.now() } : null,
  );
  const [desktopFailure, setDesktopFailure] = useState<DesktopFailureInfo | null>(null);
  /** Bumped by [重试启动] to re-run the desktop boot effect. */
  const [desktopAttempt, setDesktopAttempt] = useState(0);
  /** Set when the user cancels; keeps the kill's rejection from overwriting the card. */
  const desktopCancelledRef = useRef(false);
  const [wsStatus, setWsStatus] = useState<WsStatus>('closed');
  const [wsBannerSuppressed, setWsBannerSuppressed] = useState(true);
  const socketStatusRef = useRef<WsStatus>('closed');
  const socketSettledRef = useRef(false);
  const [metaAttempt, setMetaAttempt] = useState(0);
  const metaFailureCountRef = useRef(0);
  const [pairedAuthRevoked, setPairedAuthRevoked] = useState(false);
  const verifiedDesktopRef = useRef<{
    selection: ConnectionSelection; client: KikiClient; meta: MetaResponse; homeId: string; scopeId: string;
  } | null>(null);
  const desktopRecoveryRef = useRef<{ client: KikiClient; phase: 'checking' | 'failed' | 'blocked'; suspended?: boolean } | null>(null);
  const desktopRebindingRef = useRef(false);
  const rebindingClientRef = useRef<KikiClient | null>(null);
  const clientRef = useRef<KikiClient | null>(null);
  const controllersRef = useRef(new LiveControllerRegistry());
  const connectionEpochRef = useRef(0);
  const sshAttemptRef = useRef(0);
  const initialEmbeddedLocal = embeddedAndroid && selection?.source === 'local-detection' ? selection : null;
  const localSelectionRef = useRef<ConnectionSelection | null>(initialEmbeddedLocal);
  const [localSelection, setLocalSelection] = useState<ConnectionSelection | null>(initialEmbeddedLocal);
  const updateLocalSelection = useCallback((next: ConnectionSelection | null) => {
    localSelectionRef.current = next;
    setLocalSelection(next);
  }, []);
  const stagedClientRef = useRef<{ selection: ConnectionSelection; client: KikiClient; meta: MetaResponse } | null>(null);
  const boundHomeIdsRef = useRef(new Map<string, string>());
  const connectedSshProfileRef = useRef<{ id: string; tunnelId: string } | null>(null);
  const scopePreparingRef = useRef(false);
  const reloadSelectionRef = useRef<{ promise: Promise<ConnectionSelection | null> | null; consumed: boolean }>({ promise: null, consumed: false });
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const isStagedShellSource = (source: ConnectionSelection['source'] | undefined): boolean =>
    source === 'app-shell' || (embeddedAndroid && source === 'local-detection');
  const pairedShellTokenRef = useRef<string | null>(
    isStagedShellSource(selection?.source) ? selection!.config.token.trim() : null,
  );
  if (isStagedShellSource(selection?.source) && selection!.config.token.trim() !== '') {
    pairedShellTokenRef.current = selection!.config.token.trim();
  }
  const leaseClientIdRef = useRef(nextGuiLeaseClientId());
  /** Set by the desktop/local-detection recovery effect; called when the local socket drops. */
  const rediscoverRef = useRef<((immediate?: boolean) => void) | undefined>(undefined);
  const retryDiscoveryRef = useRef<(() => void) | undefined>(undefined);

  useEffect(() => {
    host.connection.setWorkspaceScope?.(selection?.source === 'ssh' ? 'ssh' : 'local');
    return () => host.connection.setWorkspaceScope?.('local');
  }, [host, selection?.source]);

  useEffect(() => {
    if (!vscodeRuntime) return;
    let cancelled = false;
    void host.connection.discover().then(
      (connection) => {
        if (cancelled) return;
        if (connection === null) return;
        connectionEpochRef.current += 1;
        setSelection({
          config: connection.config,
          persist: connection.persist,
          source: 'local-detection',
        });
      },
      (error: unknown) => {
        if (cancelled) return;
        setConnectError({
          kind: 'raw',
          text: error instanceof Error ? error.message : String(error),
        });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [host, vscodeRuntime]);

  // The desktop shell resolves an existing daemon before spawning its own.
  // Keep the shared home token in React memory only.
  useEffect(() => {
    if (!isDesktopHost(host)) return;
    let cancelled = false;
    let resolveGeneration = 0;
    desktopCancelledRef.current = false;
    let unlisten: (() => void) | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryAttempt = 0;
    const retryDiscovery = () => {
      if (cancelled || desktopCancelledRef.current || retryTimer !== undefined || desktopRecoveryRef.current?.phase === 'blocked') return;
      const delay = Math.min(1_000 * 2 ** Math.min(retryAttempt++, 4), 10_000);
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        if (cancelled || desktopCancelledRef.current || scopePreparingRef.current) return;
        const source = selectionRef.current?.source;
        if (source !== undefined && source !== 'desktop' && source !== 'ssh' && source !== 'remote') return;
        resolveDesktopConnection();
      }, delay);
    };
    const recoverySucceeded = () => {
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      retryTimer = undefined;
      retryAttempt = 0;
    };

    const retainedDesktop = () => {
      const known = verifiedDesktopRef.current;
      return known !== null && known.selection === selectionRef.current && known.client === localClientRef.current &&
        known.homeId === (activeSpace()?.homeId ?? 'main') && known.scopeId === (selectionRef.current?.scopeId ?? 'local')
        ? known : null;
    };
    const keepDisconnected = (error: unknown): boolean => {
      const known = retainedDesktop();
      if (known === null) return false;
      const failure = normalizeDesktopFailure(error);
      desktopRecoveryRef.current = { client: known.client, phase: failure.kind === undefined ? 'failed' : 'blocked',
        suspended: failure.kind !== undefined || desktopRecoveryRef.current?.suspended === true };
      setWsStatus('closed');
      setWsBannerSuppressed(false);
      setDesktopBoot(null);
      setDesktopFailure(failure);
      if (failure.kind === undefined) retryDiscovery();
      else { recoverySucceeded(); known.client.suspendDesktop(); }
      return true;
    };
    let resolving = false;
    const resolveDesktopConnection = (readyConfig?: ConnectionConfig) => {
      if (cancelled || (resolving && readyConfig === undefined) || desktopCancelledRef.current) return;
      resolving = true;
      const generation = ++resolveGeneration;
      const retained = retainedDesktop();
      const wasBlocked = desktopRecoveryRef.current?.suspended === true;
      if (retained !== null) {
        const alreadyOpen = socketStatusRef.current === 'open' && !wasBlocked;
        if (!alreadyOpen) {
          desktopRecoveryRef.current = { client: retained.client, phase: 'checking', suspended: wasBlocked };
          setWsStatus('connecting');
        }
      } else if (!isDesktopSelection(selectionRef.current)) {
        updateLocalSelection(null);
      }
      if (selectionRef.current === null) setDesktopBoot((boot) => ({ stage: 'waiting', startedAtMs: boot?.startedAtMs ?? Date.now() }));
      const startedFor = selectionRef.current;
      const startedEpoch = connectionEpochRef.current;
      const stillWanted = () => !cancelled && !desktopCancelledRef.current && generation === resolveGeneration &&
        selectionRef.current === startedFor && connectionEpochRef.current === startedEpoch;
      const resume = reloadSelectionRef.current;
      if (readyConfig === undefined) resume.promise ??= (host.connection.takeScopeConnection?.() ?? Promise.resolve(null)).then((handoff): ConnectionSelection | null => {
        if (handoff === null) return null;
        const resolved = handoff.connection;
        return { config: resolved.config, persist: false, source: 'ssh', scopeId: `ssh:${handoff.profile.id}`, profile: handoff.profile,
          tunnelId: resolved.tunnelId, serverHomeId: resolved.serverHomeId, serverInstanceId: resolved.serverInstanceId,
          serverVersion: resolved.serverVersion, buildId: resolved.buildId, buildChannel: resolved.buildChannel };
      }).catch(() => null);
      const discovery = readyConfig === undefined ? host.connection.discover() : Promise.resolve({ config: readyConfig, persist: false });
      void Promise.all([discovery, resume.consumed || readyConfig !== undefined ? Promise.resolve(null) : resume.promise]).then(
        async ([connection, handoff]) => {
          if (cancelled || desktopCancelledRef.current || generation !== resolveGeneration) return;
          // A native SSH handoff is a separately authorized destination.
          if (handoff === null && !stillWanted()) return;
          setDesktopBoot(null);
          const onPeer = !isDesktopSelection(selectionRef.current) && selectionRef.current !== null;
          if (connection === null) {
            if (keepDisconnected(new Error('Desktop connection discovery returned no verified endpoint.'))) return;
            updateLocalSelection(null);
            if (onPeer) return;
            setConnectError({ kind: 'key', key: 'conn.desktopNoServer' });
            retryDiscovery();
            return;
          }
          if (retained !== null && handoff === null) {
            const sameEndpoint = sameDesktopEndpoint(retained.selection.config, connection.config);
            const candidate = sameEndpoint && !wasBlocked ? retained.client : new KikiClient({
              baseUrl: connection.config.url.trim().replace(/\/+$/, ''), token: connection.config.token.trim(), timeoutMs: requestTimeoutMs,
            });
            let nextMeta: MetaResponse;
            try { nextMeta = await candidate.meta(); }
            finally { if (candidate !== retained.client) void candidate.klient.close(); }
            if (!stillWanted() || retainedDesktop() !== retained) return;
            const identity = desktopIdentity(retained.meta, nextMeta);
            if (!retained.meta.server_home_id || retained.meta.server_home_id !== nextMeta.server_home_id ||
                retained.meta.current_space_id !== nextMeta.current_space_id || nextMeta.current_space_id !== retained.homeId) {
              throw new DesktopConnectionFailure('identity', 'The desktop backend home or space changed. Reopen the intended space to connect.');
            }
            if (retained.meta.dangerous_bypass_auth !== nextMeta.dangerous_bypass_auth || nextMeta.dangerous_bypass_auth !== false) {
              throw new DesktopConnectionFailure('authentication', 'The desktop backend authentication mode changed. This connection is blocked.');
            }
            if (identity === 'unknown') throw new DesktopConnectionFailure('identity', 'The desktop backend identity could not be verified.');
            if (wasBlocked || !sameEndpoint || identity === 'changed') {
              const local: ConnectionSelection = { config: connection.config, persist: false, source: 'desktop', scopeId: retained.scopeId };
              // No disconnected render: the transport, local control and active
              // selection adopt the same verified generation in one commit.
              desktopRecoveryRef.current = null;
              desktopRebindingRef.current = true;
              try { retained.client.rebindDesktop(connection.config); }
              finally { desktopRebindingRef.current = false; }
              connectionEpochRef.current += 1;
              restoredMetaRef.current = { client: retained.client, meta: nextMeta };
              localControlRef.current = { selection: local, client: retained.client, timeoutMs: requestTimeoutMs };
              setLocalControl(localControlRef.current);
              updateLocalSelection(local);
              setClients({ endpoint: connection.config.url.trim().replace(/\/+$/, ''), token: connection.config.token.trim(), scopeId: retained.scopeId, client: retained.client });
              selectionRef.current = local;
              setSelection(local);
              verifiedDesktopRef.current = { ...retained, selection: local, meta: nextMeta };
              void queryClient.invalidateQueries();
            } else {
              verifiedDesktopRef.current = { ...retained, meta: nextMeta };
              desktopRecoveryRef.current = null;
            }
            recoverySucceeded();
            setDesktopFailure(null);
            setMeta(nextMeta);
            setConnectError(null);
            setWsStatus(socketStatusRef.current);
            if (socketStatusRef.current !== 'open') retained.client.klient.terminal.nudge();
            return;
          }
          recoverySucceeded();
          setDesktopFailure(null);
          const local: ConnectionSelection = { config: connection.config, persist: false, source: 'desktop', scopeId: 'local' };
          updateLocalSelection(local);
          if (handoff !== null && !resume.consumed) {
            resume.consumed = true;
            resume.promise = Promise.resolve(null);
            selectionRef.current = handoff;
            if (handoff.profile && handoff.tunnelId) connectedSshProfileRef.current = { id: handoff.profile.id, tunnelId: handoff.tunnelId };
            connectionEpochRef.current += 1;
            setSelection(handoff);
            return;
          }
          if (onPeer || !stillWanted()) return;
          if (startedFor === null && startedEpoch === 0 && remoteBootRef.current === null) prefetchBootMeta(requestTimeoutMs, local.config);
          if (retained !== null) scopesRef.current.get(retained.scopeId)?.clear();
          verifiedDesktopRef.current = null;
          desktopRecoveryRef.current = null;
          setMeta(null);
          setConnectError(null);
          connectionEpochRef.current += 1;
          selectionRef.current = local;
          setSelection(local);
        },
      ).catch((error: unknown) => {
        if (!stillWanted() || keepDisconnected(error)) return;
        updateLocalSelection(null);
        if (!isDesktopSelection(selectionRef.current) && selectionRef.current !== null) return;
        connectionEpochRef.current += 1;
        setDesktopBoot(null);
        setMeta(null);
        selectionRef.current = null;
        setSelection(null);
        const failure = normalizeDesktopFailure(error);
        setDesktopFailure(failure);
        if (failure.kind === undefined) retryDiscovery();
        else recoverySucceeded();
      }).finally(() => { if (generation === resolveGeneration) resolving = false; });
    };

    // Recovery is triggered by a lost owned connection, not by startup progress.
    // Repeated socket notifications share the outstanding discovery; the short
    // timer only groups socket events and is not process admission control.
    let rediscovery: ReturnType<typeof setTimeout> | undefined;
    rediscoverRef.current = undefined;
    const runRediscoverLocal = () => {
      if (cancelled || desktopRecoveryRef.current?.phase === 'blocked') return;
      // Desktop sockets and the retained local-control socket may request
      // recovery. The resolver preserves an SSH/remote active selection.
      const source = selectionRef.current?.source;
      if (!isDesktopSelection(selectionRef.current) && source !== 'ssh' && source !== 'remote') return;
      if (scopePreparingRef.current) return;
      resolveDesktopConnection();
    };
    const rediscoverLocal = (immediate = false) => {
      if (immediate) {
        if (rediscovery !== undefined) {
          clearTimeout(rediscovery);
          rediscovery = undefined;
        }
        if (retryTimer !== undefined) {
          clearTimeout(retryTimer);
          retryTimer = undefined;
        }
        retryAttempt = 0;
        runRediscoverLocal();
        return;
      }
      if (rediscovery !== undefined) return;
      rediscovery = setTimeout(() => {
        rediscovery = undefined;
        runRediscoverLocal();
      }, 250);
    };
    rediscoverRef.current = rediscoverLocal;
    retryDiscoveryRef.current = retryDiscovery;

    // Stage events describe work owned by native, never request more work.
    // Native recovery supplies its authenticated ready endpoint directly.
    // SSH/remote windows only refresh local control; manual sources stay put.
    const stageKeepsActiveSelection = () => selectionRef.current?.source === 'ssh' || selectionRef.current?.source === 'remote';
    const stageMayRetarget = () => selectionRef.current === null || isDesktopSelection(selectionRef.current);
    void host.connection.onBackendStage((payload) => {
      if (cancelled || desktopCancelledRef.current || scopePreparingRef.current) return;
      if (payload === 'waiting') {
        if (!resolving || !stageMayRetarget()) return;
        setDesktopBoot((boot) => ({ stage: 'waiting', startedAtMs: boot?.startedAtMs ?? Date.now() }));
        return;
      }
      if (payload !== null && typeof payload === 'object' && 'stage' in payload && payload.stage === 'ready' && 'connection' in payload) {
        if ((!stageMayRetarget() && !stageKeepsActiveSelection()) || (resolving && retainedDesktop() === null)) return;
        const config = payload.connection;
        if (config === null || typeof config !== 'object' || !('url' in config) || typeof config.url !== 'string' || !('token' in config) || typeof config.token !== 'string') return;
        if (stageKeepsActiveSelection()) {
          updateLocalSelection({ config: { url: config.url, token: config.token }, persist: false, source: 'desktop', scopeId: 'local' });
        } else {
          resolveDesktopConnection({ url: config.url, token: config.token });
        }
        return;
      }
      if (
        payload === null ||
        typeof payload !== 'object' ||
        !('stage' in payload) ||
        payload.stage !== 'failed' ||
        !('failure' in payload)
      ) {
        return;
      }
      if (!stageMayRetarget()) return;
      resolveGeneration += 1;
      resolving = false;
      if (keepDisconnected(payload.failure)) return;
      updateLocalSelection(null);
      connectionEpochRef.current += 1;
      setMeta(null);
      setSelection(null);
      setConnectError(null);
      setDesktopBoot(null);
      const failure = normalizeDesktopFailure(payload.failure);
      setDesktopFailure(failure);
      if (failure.kind === undefined) retryDiscovery();
      else recoverySucceeded();
    }).then(
      (fn) => {
        if (cancelled) fn();
        else {
          unlisten = fn;
          resolveDesktopConnection();
        }
      },
      () => {
        resolveDesktopConnection();
      },
    );

    return () => {
      cancelled = true;
      resolveGeneration += 1;
      if (rediscovery !== undefined) clearTimeout(rediscovery);
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      if (retryDiscoveryRef.current === retryDiscovery) retryDiscoveryRef.current = undefined;
      // The socket's status handler outlives this effect, so the ref it calls
      // has to stop naming a timer from a torn-down effect.
      if (rediscoverRef.current === rediscoverLocal) rediscoverRef.current = undefined;
      unlisten?.();
    };
  }, [host, desktopAttempt, updateLocalSelection, requestTimeoutMs]);


  const retryDesktopBoot = useCallback(() => {
    setDesktopFailure(null);
    setConnectError(null);
    setDesktopBoot({ stage: 'spawning', startedAtMs: Date.now() });
    setDesktopAttempt((attempt) => attempt + 1);
  }, []);

  const cancelDesktopBoot = useCallback(() => {
    desktopCancelledRef.current = true;
    setDesktopBoot(null);
    setDesktopFailure({ message: t('connect.desktopCancelled'), stderrTail: [], logPath: null });
    void host.connection.cancelStartup?.().catch(() => undefined);
  }, [host, t]);

  const localEndpoint = localSelection?.config.url.trim().replace(/\/+$/, '') ?? null;
  const localToken = localSelection?.config.token.trim() ?? null;
  const [localControl, setLocalControl] = useState<{ selection: ConnectionSelection; client: KikiClient; timeoutMs: number } | null>(null);
  const localControlRef = useRef(localControl);
  localControlRef.current = localControl;
  const localClient = localSelection !== null && localControl?.selection === localSelection ? localControl.client : null;
  const localClientRef = useRef(localClient);
  localClientRef.current = localClient;
  const restoredMetaRef = useRef<{ client: KikiClient; meta: MetaResponse } | null>(null);

  useEffect(() => {
    if (localSelection === null || localEndpoint === null || localToken === null || !isValidConnectionUrl(localEndpoint)) {
      setLocalControl(null);
      return;
    }
    if (localControlRef.current?.selection === localSelection && localControlRef.current.timeoutMs === requestTimeoutMs) return;
    let instance: KikiClient;
    try {
      instance = new KikiClient({
        baseUrl: localEndpoint, token: localToken, timeoutMs: requestTimeoutMs,
        onSessionMutation: (sessionId) => {
          const localQueries = scopesRef.current.get(localSelection.scopeId ?? 'local');
          if (localQueries !== undefined) refreshSessionAttention(localQueries, sessionId);
        },
      });
    } catch {
      setLocalControl(null);
      return;
    }
    localControlRef.current = { selection: localSelection, client: instance, timeoutMs: requestTimeoutMs };
    setLocalControl(localControlRef.current);
  }, [localSelection, localEndpoint, localToken, requestTimeoutMs]);

  useEffect(() => {
    const controllers = controllersRef.current;
    const scopes = scopesRef.current;
    return () => {
      controllers.clearParked();
      for (const clientToClear of scopes.values()) {
        clientToClear.clear();
      }
    };
  }, []);

  useEffect(() => {
    const instance = localControl?.client;
    const controllers = controllersRef.current;
    return () => {
      if (instance === undefined) return;
      if (verifiedDesktopRef.current?.client === instance) verifiedDesktopRef.current = null;
      if (desktopRecoveryRef.current?.client === instance) desktopRecoveryRef.current = null;
      controllers.evictScope(instance);
      void (typeof instance.dispose === 'function' ? instance.dispose() : instance.klient.close());
    };
  }, [localControl?.client]);

  useEffect(() => {
    if (!isDesktopHost(host) || localClient === null || (selection?.source !== 'ssh' && selection?.source !== 'remote')) return;
    return localClient.klient.terminal.onStatus((status) => {
      if (status === 'closed') rediscoverRef.current?.();
    });
  }, [host, localClient, selection?.source]);

  const endpoint = config?.url.trim().replace(/\/+$/, '') ?? null;
  const token = config?.token.trim() ?? null;
  const [clients, setClients] = useState<{
    endpoint: string;
    token: string;
    scopeId: string;
    client: KikiClient;
  } | null>(null);
  const usesLocalControl = selection?.source === 'desktop' || (localSelection !== null && selection === localSelection);
  const staged = stagedClientRef.current?.selection === selection ? stagedClientRef.current : null;
  const selectedLocalClient = usesLocalControl ? localClient : null;
  const client = staged?.client ?? (clients?.endpoint === endpoint && clients.token === token && clients.scopeId === scopeId &&
    (!usesLocalControl || clients.client === selectedLocalClient) ? clients.client : null);
  clientRef.current = client;
  const klient = client?.klient ?? null;

  useEffect(() => {
    if (isDesktopHost(host) || selection?.source !== 'local-detection' || embeddedAndroid) return;
    let cancelled = false;
    let resolving = false;
    let resolveGeneration = 0;
    let rediscovery: ReturnType<typeof setTimeout> | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryAttempt = 0;

    const clearRetry = () => {
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
      retryAttempt = 0;
    };

    const retainedLocal = () => {
      const known = verifiedDesktopRef.current;
      return known !== null &&
        known.selection === selectionRef.current &&
        known.selection.source === 'local-detection' &&
        known.client === clientRef.current
        ? known
        : null;
    };

    const scheduleRetry = () => {
      if (cancelled || retryTimer !== undefined || socketStatusRef.current === 'open') return;
      const delay = Math.min(1_000 * 2 ** Math.min(retryAttempt++, 4), 10_000);
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        if (cancelled || scopePreparingRef.current || socketStatusRef.current === 'open') return;
        if (selectionRef.current?.source !== 'local-detection') return;
        resolveLocalDetection();
      }, delay);
    };

    const resolveLocalDetection = () => {
      if (cancelled || resolving || scopePreparingRef.current) return;
      const retained = retainedLocal();
      if (retained === null) return;
      resolving = true;
      const generation = ++resolveGeneration;
      const startedEpoch = connectionEpochRef.current;
      const stillWanted = () =>
        !cancelled &&
        generation === resolveGeneration &&
        connectionEpochRef.current === startedEpoch &&
        retainedLocal() === retained;
      void host.connection.discover().then(async (connection) => {
        if (!stillWanted()) return;
        if (connection === null) {
          scheduleRetry();
          return;
        }
        const sameEndpoint = sameDesktopEndpoint(retained.selection.config, connection.config);
        if (sameEndpoint) {
          clearRetry();
          if (socketStatusRef.current !== 'open') retained.client.klient.terminal.nudge();
          return;
        }
        const nextEndpoint = connection.config.url.trim().replace(/\/+$/, '');
        const nextToken = connection.config.token.trim();
        const candidate = new KikiClient({
          baseUrl: nextEndpoint,
          token: nextToken,
          timeoutMs: requestTimeoutMs,
        });
        let nextMeta: MetaResponse;
        try {
          nextMeta = await candidate.meta();
        } finally {
          void candidate.klient.close();
        }
        if (!stillWanted()) return;
        if (
          (retained.meta.server_home_id && nextMeta.server_home_id && retained.meta.server_home_id !== nextMeta.server_home_id) ||
          (retained.meta.current_space_id !== undefined && nextMeta.current_space_id !== undefined && retained.meta.current_space_id !== nextMeta.current_space_id)
        ) {
          return;
        }
        clearRetry();
        const nextSelection: ConnectionSelection = {
          config: connection.config,
          persist: false,
          source: 'local-detection',
          scopeId: retained.scopeId,
        };
        desktopRebindingRef.current = true;
        try {
          retained.client.rebindDesktop(connection.config);
        } finally {
          desktopRebindingRef.current = false;
        }
        rebindingClientRef.current = retained.client;
        connectionEpochRef.current += 1;
        restoredMetaRef.current = { client: retained.client, meta: nextMeta };
        setClients({ endpoint: nextEndpoint, token: nextToken, scopeId: retained.scopeId, client: retained.client });
        selectionRef.current = nextSelection;
        setSelection(nextSelection);
        verifiedDesktopRef.current = { ...retained, selection: nextSelection, meta: nextMeta };
        setMeta(nextMeta);
        setConnectError(null);
        void queryClient.invalidateQueries();
      }).catch(() => {
        if (!stillWanted()) return;
        scheduleRetry();
      }).finally(() => {
        if (generation === resolveGeneration) resolving = false;
      });
    };

    const rediscoverLocalDetection = (immediate = false) => {
      if (immediate) {
        if (rediscovery !== undefined) {
          clearTimeout(rediscovery);
          rediscovery = undefined;
        }
        clearRetry();
        resolveLocalDetection();
        return;
      }
      if (rediscovery !== undefined) return;
      rediscovery = setTimeout(() => {
        rediscovery = undefined;
        resolveLocalDetection();
      }, 250);
    };

    rediscoverRef.current = rediscoverLocalDetection;
    return () => {
      cancelled = true;
      resolveGeneration += 1;
      if (rediscovery !== undefined) clearTimeout(rediscovery);
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      if (rediscoverRef.current === rediscoverLocalDetection) rediscoverRef.current = undefined;
    };
  }, [host, selection?.source, requestTimeoutMs, queryClient]);

  useEffect(() => {
    if (endpoint === null || token === null || (usesLocalControl && selectedLocalClient === null)) return;
    if (!isValidConnectionUrl(endpoint)) {
      setClients(null);
      setMeta(null);
      setConnectError({ kind: 'key', key: 'st.conn.urlInvalid' });
      return;
    }
    const onSessionMutation = (sessionId: string) => { refreshSessionAttention(queryClient, sessionId); };
    const rebound = rebindingClientRef.current !== null && clients?.client === rebindingClientRef.current ? rebindingClientRef.current : null;
    let instance: KikiClient;
    try {
      instance = staged?.client ?? selectedLocalClient ?? rebound ?? (selection?.source === 'remote'
        ? createRemoteSpaceClient({ endpoint, token, connectionId: selection.connectionId!, timeoutMs: requestTimeoutMs, onSessionMutation })
        : new KikiClient({ baseUrl: endpoint, token, timeoutMs: requestTimeoutMs, onSessionMutation }));
    } catch (error: unknown) {
      setClients(null);
      setMeta(null);
      setConnectError({ kind: 'raw', text: error instanceof Error ? error.message : String(error) });
      return;
    }
    if (rebindingClientRef.current === instance) rebindingClientRef.current = null;
    metaFailureCountRef.current = 0;
    setClients({ endpoint, token, scopeId, client: instance });
    const controllers = controllersRef.current;
    return () => {
      // The local-control owner retains this client through endpoint handoff
      // and while an SSH/remote selection is active.
      if (instance === selectedLocalClient || instance === localClientRef.current || instance === rebindingClientRef.current) return;
      if (verifiedDesktopRef.current?.client === instance) verifiedDesktopRef.current = null;
      if (desktopRecoveryRef.current?.client === instance) desktopRecoveryRef.current = null;
      controllers.evictScope(instance);
      void (typeof instance.dispose === 'function' ? instance.dispose() : instance.klient.close());
    };
  }, [endpoint, token, scopeId, requestTimeoutMs, queryClient, usesLocalControl, selectedLocalClient, staged?.client]);

  // Validate the config against /meta before entering the app.
  useEffect(() => {
    if (client === null || (remoteBootRef.current !== null && selection?.source !== 'remote')) return;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const connectionEpoch = connectionEpochRef.current;
    setConnectError(null);
    const restored = staged?.client === client ? staged : restoredMetaRef.current?.client === client ? restoredMetaRef.current : null;
    if (restored !== null) restoredMetaRef.current = null;
    const prefetch = new AbortController();
    const prefetched = restored === null && endpoint !== null && token !== null ? takePrefetchedMeta(endpoint, token, prefetch.signal) : null;
    const metaPromise = restored !== null
      ? Promise.resolve(restored.meta)
      : prefetched !== null
        ? prefetched.then((cached) => cached ?? client.meta())
        : client.meta();
    metaPromise.then(
      (value) => {
        if (cancelled || connectionEpoch !== connectionEpochRef.current) return;
        metaFailureCountRef.current = 0;
        setPairedAuthRevoked(false);
        scrubUrl();
        if (selection?.source === 'ssh') {
          const claimedHomeId = selection.serverHomeId;
          const priorHomeId = boundHomeIdsRef.current.get(scopeId);
          if (!claimedHomeId || !selection.serverInstanceId || !selection.serverVersion ||
              value.server_home_id !== claimedHomeId || value.server_id !== selection.serverInstanceId ||
              value.server_version !== selection.serverVersion ||
              value.dangerous_bypass_auth !== false ||
              (value.build_id ?? null) !== selection.buildId ||
              (value.build_channel ?? null) !== selection.buildChannel ||
              (priorHomeId !== undefined && priorHomeId !== claimedHomeId)) {
            setMeta(null);
            setConnectError({ kind: 'raw', text: 'SSH server identity changed or could not be verified. This connection is blocked.' });
            return;
          }
          boundHomeIdsRef.current.set(scopeId, claimedHomeId);
        }
        if (selection?.source === 'remote' && (!selection.serverHomeId || value.server_home_id !== selection.serverHomeId)) {
          setMeta(null);
          setConnectError({ kind: 'raw', text: 'identity-mismatch' });
          return;
        }
        if (
          selection?.source !== 'remote' &&
          selection?.source !== 'stored' &&
          selection?.source !== 'app-shell' &&
          selection?.persist === true &&
          config !== null
        ) {
          writeStoredConfig(config);
        }
        if ((selection?.source === 'desktop' || selection?.source === 'local-detection') && selection === selectionRef.current) {
          verifiedDesktopRef.current = { selection, client, meta: value, homeId: spaceKey, scopeId };
          desktopRecoveryRef.current = null;
        }
        setMeta(value);
      },
      (error: unknown) => {
        if (cancelled || connectionEpoch !== connectionEpochRef.current) return;
        setMeta(null);
        const errorText =
          error instanceof ApiError
            ? error.message
            : error instanceof Error
              ? error.message
              : String(error);
        const errorCode =
          error instanceof ApiError
            ? error.code
            : typeof (error as { readonly code?: unknown })?.code === 'number'
              ? (error as { readonly code: number }).code
              : typeof (error as { readonly status?: unknown })?.status === 'number'
                ? (error as { readonly status: number }).status
                : undefined;
        const authRejected =
          errorCode === 401 ||
          errorCode === 403 ||
          errorCode === 40100 ||
          errorCode === API_CODES.UNAUTHORIZED ||
          errorCode === 40300 ||
          errorCode === 40301;
        if (selection?.source === 'app-shell' || (embeddedAndroid && selection?.source === 'local-detection')) {
          setPairedAuthRevoked(authRejected);
          if (!authRejected) {
            const pageHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
            const browserOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
            if (!pageHidden && !browserOffline) {
              const delayMs = Math.min(1_500 * 2 ** Math.min(metaFailureCountRef.current, 5), 30_000);
              metaFailureCountRef.current += 1;
              retryTimer = setTimeout(() => {
                if (!cancelled && connectionEpoch === connectionEpochRef.current) {
                  setMetaAttempt((attempt) => attempt + 1);
                }
              }, delayMs);
            }
          }
        } else {
          setPairedAuthRevoked(false);
        }
        setConnectError({
          kind: 'raw',
          text: errorText,
        });
        // A failed deep link still carried a token; it must not sit in the
        // address bar (retry happens from the form, not the URL).
        scrubUrl();
        if (selection?.source === 'desktop') retryDiscoveryRef.current?.();
      },
    );
    return () => {
      cancelled = true;
      prefetch.abort();
      if (retryTimer !== undefined) clearTimeout(retryTimer);
    };
  }, [client, config, selection?.persist, selection?.source, metaAttempt]);

  // One socket per connection; frames route to registered session controllers.
  const connected = config !== null && meta !== null && client !== null;

  useEffect(() => {
    if (!connected || client === null || isPeerConnectionSource(selection?.source)) return;
    let interval: number | undefined;
    const renew = () => {
      void client.renewLease({ clientId: leaseClientIdRef.current, kind: 'gui' }).catch((error: unknown) => {
        if (isLocalOwnerRequiredError(error) && interval !== undefined) {
          window.clearInterval(interval);
          interval = undefined;
        }
      });
    };
    renew();
    interval = window.setInterval(renew, GUI_LEASE_INTERVAL_MS);
    return () => {
      if (interval !== undefined) window.clearInterval(interval);
    };
  }, [client, connected, selection?.source]);

  useEffect(() => {
    if (!connected || selection?.source !== 'ssh' || !host.connection.sshTunnelRunning) return;
    const profileId = selection.profile?.id;
    const tunnelId = selection.tunnelId;
    if (!profileId || !tunnelId) return;
    let active = true;
    let pending = false;
    const check = () => {
      if (pending) return;
      pending = true;
      void host.connection.sshTunnelRunning!(profileId, tunnelId).then(
        (running) => {
          if (!active || running) return;
          connectionEpochRef.current += 1;
          setMeta(null);
          setConnectError({ kind: 'raw', text: 'SSH tunnel disconnected. Check the remote service and connect again.' });
        },
        (error: unknown) => {
          if (!active) return;
          connectionEpochRef.current += 1;
          setMeta(null);
          setConnectError({ kind: 'raw', text: `Cannot check the SSH tunnel: ${String(error)}` });
        },
      ).finally(() => { pending = false; });
    };
    check();
    const interval = window.setInterval(check, 2_000);
    return () => { active = false; window.clearInterval(interval); };
  }, [connected, selection?.source, selection?.profile?.id, selection?.tunnelId, host]);

  const supportsRediscovery = usesLocalControl || selection?.source === 'local-detection';
  const socket = useMemo(() => {
    const terminal = connected ? klient?.terminal ?? null : null;
    if (terminal === null || !supportsRediscovery) return terminal;
    return {
      ...terminal,
      nudge: () => {
        if (desktopRecoveryRef.current?.client === client && desktopRecoveryRef.current.phase === 'blocked') return;
        terminal.nudge();
        if (desktopRecoveryRef.current?.client === client || socketStatusRef.current !== 'open') rediscoverRef.current?.(true);
      },
    };
  }, [connected, klient, client, supportsRediscovery]);

  useEffect(() => {
    if (socket === null || klient === null) return;
    let active = true;
    let everOpened = false;
    socketSettledRef.current = false;
    setWsBannerSuppressed(true);
    let transientGraceTimer: ReturnType<typeof setTimeout> | undefined;
    let initialGraceTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
      initialGraceTimer = undefined;
      if (!active || socketSettledRef.current) return;
      socketSettledRef.current = true;
      setWsBannerSuppressed(false);
    }, 2_500);
    const subscribeSearchIndex = () => {
      const subscription = klient.events.on('search.indexStateChanged', (state) => {
        void queryClient.cancelQueries({ queryKey: ['search-index-state'] }).then(() => {
          if (active && searchIndex === subscription) queryClient.setQueryData(['search-index-state'], state);
        });
      });
      void subscription.ready.then(() => {
        if (active && searchIndex === subscription) return queryClient.invalidateQueries({ queryKey: ['search-index-state'] });
      }).catch(() => {});
      return subscription;
    };
    let searchIndex = subscribeSearchIndex();
    let offUsage = subscribeUsageFreshness(klient, queryClient);
    // A plugin change moves capabilities, skills, MCP, panels and commands too,
    // and a reconnect can carry one this window never saw.
    let offPlugins = subscribePluginFreshness(klient, queryClient);
    let offPersonas = subscribePersonaFreshness(klient, queryClient);
    let pendingWorkChanges = new Map<string, SessionWorkChangedPatch>();
    let workChangedTimer: ReturnType<typeof setTimeout> | undefined;
    let lastWorkChangedFlushAt = 0;
    const WORK_CHANGED_BURST_MS = 120;
    const applyWorkChanges = () => {
      if (!active || pendingWorkChanges.size === 0) return;
      const batch = pendingWorkChanges;
      pendingWorkChanges = new Map();
      lastWorkChangedFlushAt = Date.now();
      startTransition(() => {
        queryClient.setQueriesData<SessionListData>({ queryKey: ['sessions'] }, (old) => {
          const next = mergeSessionWorkChanged(old, batch);
          return next === old ? undefined : next;
        });
        queryClient.setQueriesData<Session>({ queryKey: ['thread-ref'] }, (old) => {
          if (old === undefined) return undefined;
          const change = batch.get(old.id);
          if (change === undefined) return undefined;
          const next = patchSessionWorkChanged(old, change);
          return next === old ? undefined : next;
        });
      });
    };
    const flushPendingWorkChanges = () => {
      workChangedTimer = undefined;
      if (!active || pendingWorkChanges.size === 0) return;
      const typingDelay = interactiveInputRemainingMs();
      if (typingDelay > 0) {
        workChangedTimer = setTimeout(flushPendingWorkChanges, typingDelay);
        return;
      }
      applyWorkChanges();
    };
    const workChanged = klient.events.on('session.workChanged', (change) => {
      const typingDelay = interactiveInputRemainingMs();
      const burstDelay = lastWorkChangedFlushAt > 0
        ? Math.max(0, WORK_CHANGED_BURST_MS - (Date.now() - lastWorkChangedFlushAt))
        : 0;
      const delay = Math.max(typingDelay, burstDelay);
      pendingWorkChanges.set(change.sessionId, change);
      if (workChangedTimer !== undefined) return;
      if (delay <= 0) applyWorkChanges();
      else workChangedTimer = setTimeout(flushPendingWorkChanges, delay);
    });
    const offStatus = socket.onStatus((status) => {
      if (!active) return;
      socketStatusRef.current = status;
      const recovery = desktopRecoveryRef.current?.client === client ? desktopRecoveryRef.current : null;
      if (status === 'open') {
        everOpened = true;
        socketSettledRef.current = true;
        if (initialGraceTimer !== undefined) {
          clearTimeout(initialGraceTimer);
          initialGraceTimer = undefined;
        }
        if (transientGraceTimer !== undefined) {
          clearTimeout(transientGraceTimer);
          transientGraceTimer = undefined;
        }
        setWsBannerSuppressed(true);
      } else if (!everOpened) {
        if (status === 'closed') {
          socketSettledRef.current = true;
          if (initialGraceTimer !== undefined) {
            clearTimeout(initialGraceTimer);
            initialGraceTimer = undefined;
          }
          setWsBannerSuppressed(false);
        }
      } else if (recovery?.phase === 'blocked' || recovery?.phase === 'failed') {
        if (transientGraceTimer !== undefined) {
          clearTimeout(transientGraceTimer);
          transientGraceTimer = undefined;
        }
        setWsBannerSuppressed(false);
      } else if (transientGraceTimer === undefined) {
        transientGraceTimer = setTimeout(() => {
          transientGraceTimer = undefined;
          if (active && socketStatusRef.current !== 'open') {
            setWsBannerSuppressed(false);
          }
        }, 1_500);
      }
      // Socket loss is not proof of a backend replacement. Keep the view while
      // discovery and /meta establish whether this is still the same instance.
      if (status === 'closed' && !desktopRebindingRef.current && desktopRecoveryRef.current?.phase !== 'blocked') {
        if (isDesktopHost(host) && isDesktopSelection(selectionRef.current)) {
          if (client !== null && verifiedDesktopRef.current?.client === client && desktopRecoveryRef.current === null) desktopRecoveryRef.current = { client, phase: 'checking' };
          rediscoverRef.current?.();
        } else if (!isDesktopHost(host) && selectionRef.current?.source === 'local-detection') {
          rediscoverRef.current?.();
        }
      }
      if (status === 'open' && desktopRecoveryRef.current?.client === client && desktopRecoveryRef.current.phase === 'checking' && desktopRecoveryRef.current.suspended !== true) {
        desktopRecoveryRef.current = null;
      }
      const nextRecovery = desktopRecoveryRef.current?.client === client ? desktopRecoveryRef.current : null;
      const effectiveStatus: WsStatus =
        nextRecovery?.phase === 'blocked' || nextRecovery?.phase === 'failed'
          ? 'closed'
          : nextRecovery !== null && status === 'open'
            ? 'connecting'
            : status;
      setWsStatus(effectiveStatus);
      if (status === 'open' && nextRecovery?.phase === 'failed') rediscoverRef.current?.();
      if (status === 'open') {
        searchIndex.dispose();
        searchIndex = subscribeSearchIndex();
        offUsage();
        offUsage = subscribeUsageFreshness(klient, queryClient);
        offPlugins();
        offPlugins = subscribePluginFreshness(klient, queryClient);
        offPersonas();
        offPersonas = subscribePersonaFreshness(klient, queryClient);
        void queryClient.invalidateQueries({ queryKey: remoteConnectionKeys.all });
        void queryClient.invalidateQueries({ queryKey: portableSpaceKeys.all });
      }
    });
    const catalog = klient.events.on('kosong.changed', () => {
      handleGlobalConnectionFrame({ type: 'event.model_catalog.changed' }, queryClient);
    });
    // The default is committed separately, after the catalog can already be visible.
    const defaultModel = klient.events.on('config.sectionChanged', ({ domain }) => {
      if (domain !== 'defaultModel') return;
      void queryClient.invalidateQueries({ queryKey: ['config'] });
      void queryClient.invalidateQueries({ queryKey: ['auth'] });
    });
    // Forward remote-connection and portable-space mutations as soon as the event facade emits them.
    let remoteConnectionsSub: { dispose(): void } | undefined;
    let portableSpacesSub: { dispose(): void } | undefined;
    try {
      const dynamicEvents = klient.events as unknown as {
        on?: (name: string, cb: () => void) => { dispose(): void };
      };
      if (typeof dynamicEvents.on === 'function') {
        remoteConnectionsSub = dynamicEvents.on('remoteConnections.changed', () => {
          handleGlobalConnectionFrame({ type: 'event.remote_connections.changed' }, queryClient);
        });
        portableSpacesSub = dynamicEvents.on('portableSpaces.changed', () => {
          handleGlobalConnectionFrame({ type: 'event.portable_spaces.changed' }, queryClient);
        });
      }
    } catch {
      remoteConnectionsSub = undefined;
      portableSpacesSub = undefined;
    }
    return () => {
      active = false;
      if (initialGraceTimer !== undefined) clearTimeout(initialGraceTimer);
      if (transientGraceTimer !== undefined) clearTimeout(transientGraceTimer);
      if (workChangedTimer !== undefined) clearTimeout(workChangedTimer);
      pendingWorkChanges.clear();
      offStatus();
      catalog.dispose();
      defaultModel.dispose();
      remoteConnectionsSub?.dispose();
      portableSpacesSub?.dispose();
      searchIndex.dispose();
      workChanged.dispose();
      offUsage();
      offPlugins();
      offPersonas();
    };
  }, [socket, klient, queryClient]);

  // Page lifecycle next to the socket's own log: a close right after a long
  // hidden-window timer gap reads very differently from one out of the blue.
  useEffect(() => {
    if (socket === null) return;
    return watchPageLifecycle();
  }, [socket]);

  const lastWakeSessionsRefreshRef = useRef(0);

  const nudgeConnection = useCallback((options?: { readonly routineWake?: boolean }) => {
    socket?.nudge();
    for (const controller of controllersRef.current) controller.nudge();
    if (options?.routineWake === true) {
      const now = Date.now();
      if (wsStatus === 'open' && now - lastWakeSessionsRefreshRef.current < 10_000) return;
      lastWakeSessionsRefreshRef.current = now;
      void queryClient.invalidateQueries({
        queryKey: ['sessions'],
        refetchType: 'active',
        predicate: (query) => query.queryKey[1] !== 'pinned',
      });
      return;
    }
    lastWakeSessionsRefreshRef.current = Date.now();
    void queryClient.invalidateQueries({ queryKey: ['sessions'], refetchType: 'active' });
  }, [socket, queryClient, wsStatus]);

  // Browser recovery events coalesce rapid handoff bursts (~150ms) and skip
  // wake work while the browser explicitly reports offline.
  useEffect(() => {
    if (socket === null) return;
    let wakeTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleWake = (forceOnline = false) => {
      if (!forceOnline && typeof navigator !== 'undefined' && navigator.onLine === false) return;
      if (wakeTimer !== undefined) clearTimeout(wakeTimer);
      wakeTimer = setTimeout(() => {
        wakeTimer = undefined;
        if (!forceOnline && typeof navigator !== 'undefined' && navigator.onLine === false) return;
        nudgeConnection({ routineWake: !forceOnline });
      }, 150);
    };
    const onOnline = () => { scheduleWake(true); };
    const onWake = () => { scheduleWake(false); };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') scheduleWake(false);
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('focus', onWake);
    window.addEventListener('pageshow', onWake);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      if (wakeTimer !== undefined) clearTimeout(wakeTimer);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('focus', onWake);
      window.removeEventListener('pageshow', onWake);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [socket, nudgeConnection]);

  useEffect(() => {
    if (connected || (selection?.source !== 'app-shell' && !(embeddedAndroid && selection?.source === 'local-detection')) || pairedAuthRevoked) return;
    const retryMeta = () => {
      metaFailureCountRef.current = 0;
      setConnectError(null);
      setMetaAttempt((attempt) => attempt + 1);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') retryMeta();
    };
    window.addEventListener('online', retryMeta);
    window.addEventListener('focus', retryMeta);
    window.addEventListener('pageshow', retryMeta);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('online', retryMeta);
      window.removeEventListener('focus', retryMeta);
      window.removeEventListener('pageshow', retryMeta);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [connected, selection?.source, pairedAuthRevoked]);

  const [needsScopeReload, setNeedsScopeReload] = useState(false);
  const clearScopeReload = useCallback(() => { setNeedsScopeReload(false); }, []);
  const activeConnectionRef =
    selection?.source === 'remote'
      ? selection.connectionId
      : selection?.source === 'ssh'
        ? selection.tunnelId
        : undefined;
  const activeScopeIdentity: NavScopeIdentity = {
    homeId: spaceKey,
    scopeId,
    serverHomeId: meta?.server_home_id,
    connectionRef: activeConnectionRef,
  };
  const adapterActiveRef = useRef({ scope: activeScopeIdentity, selection, client });
  adapterActiveRef.current = { scope: activeScopeIdentity, selection, client };
  const scopeAdapter = useMemo(() => createScopeConnectionAdapter({
    host,
    active: () => {
      const active = adapterActiveRef.current;
      if (active.selection === null || active.client === null) throw new Error('No active connection');
      return { scope: active.scope, selection: active.selection, client: active.client };
    },
    local: () => localSelectionRef.current !== null && localClientRef.current !== null
      ? { selection: localSelectionRef.current, client: localClientRef.current } : null,
    control: () => {
      if (localSelectionRef.current !== null && localClientRef.current !== null) return { selection: localSelectionRef.current, client: localClientRef.current };
      const active = adapterActiveRef.current;
      return active.selection !== null && active.client !== null && active.selection.source !== 'remote' && active.selection.source !== 'ssh'
        ? { selection: active.selection, client: active.client } : null;
    },
    createClient: (next) => next.source === 'remote'
      ? createRemoteSpaceClient({ endpoint: next.config.url, token: next.config.token, connectionId: next.connectionId!, timeoutMs: requestTimeoutMs,
        onSessionMutation: (sessionId) => { const queries = scopesRef.current.get(next.scopeId!); if (queries !== undefined) refreshSessionAttention(queries, sessionId); } })
      : new KikiClient({ baseUrl: next.config.url, token: next.config.token, timeoutMs: requestTimeoutMs }),
    reload: () => { if (remoteBootRef.current === null) setNeedsScopeReload(true); },
    preparing: (preparing) => { scopePreparingRef.current = preparing; },
    commit: (next, instance, nextMeta) => {
      sshAttemptRef.current += 1;
      connectionEpochRef.current += 1;
      if (next === adapterActiveRef.current.selection && instance === adapterActiveRef.current.client) {
        // A same-connection return only revalidates identity. Restaging this
        // already-owned client would trigger effect cleanup and then reuse it closed.
        setMeta(nextMeta);
        return;
      }
      const sourceSelection = adapterActiveRef.current.selection;
      if (next.source !== 'remote') {
        const currentLocal = activeSpace();
        if (currentLocal !== null && !currentLocal.homeId.startsWith('remote:')) {
          bootLocalSpaceRef.current = currentLocal;
        }
        configureSpaceStorage(bootLocalSpaceRef.current);
      } else {
        // Never overwrite local activeSpace() storage with a synthetic `remote:<id>` home:
        // the window's local space identity remains anchored to its real Kiki home.
        const currentLocal = activeSpace();
        if (currentLocal !== null && !currentLocal.homeId.startsWith('remote:')) {
          bootLocalSpaceRef.current = currentLocal;
        } else {
          configureSpaceStorage(bootLocalSpaceRef.current);
        }
      }
      const sourceClient = adapterActiveRef.current.client;
      if (
        next.source === 'remote'
        && sourceSelection !== null
        && sourceSelection.source !== 'remote'
        && sourceSelection.source !== 'ssh'
        && (!desktopRuntime || localSelectionRef.current === null || localClientRef.current === null)
      ) {
        const savedLocal: ConnectionSelection = { ...sourceSelection, scopeId: adapterActiveRef.current.scope.scopeId };
        updateLocalSelection(savedLocal);
        if (sourceClient !== null) {
          localControlRef.current = { selection: savedLocal, client: sourceClient, timeoutMs: requestTimeoutMs };
          localClientRef.current = sourceClient;
          setLocalControl(localControlRef.current);
        }
      } else if (!desktopRuntime && next.source !== 'remote' && next.source !== 'ssh' && localSelectionRef.current !== null) {
        updateLocalSelection(next);
      }
      const nextTunnel = next.source === 'ssh' && next.profile && next.tunnelId ? { id: next.profile.id, tunnelId: next.tunnelId } : null;
      connectedSshProfileRef.current = nextTunnel;
      // Native retains only the adopted connection and one staged tunnel. Leaving
      // for local does not revoke the exact authenticated reference in history.
      stagedClientRef.current = { selection: next, client: instance, meta: nextMeta };
      selectionRef.current = next;
      setSelection(next);
      setClients({ endpoint: next.config.url.trim().replace(/\/+$/, ''), token: next.config.token.trim(), scopeId: next.scopeId ?? 'local', client: instance });
      setConnectError(null);
      setMeta(nextMeta);
    },
  }), [host, requestTimeoutMs, desktopRuntime, updateLocalSelection]);

  useEffect(() => {
    const scope = remoteBootRef.current;
    if (scope === null || client === null || selection?.source === 'remote') return;
    const controller = new AbortController();
    void (async () => {
      const prepared = await scopeAdapter.prepare(scope, controller.signal);
      try {
        await prepared.validate(`${window.location.pathname}${window.location.search}${window.location.hash}`, controller.signal);
        controller.signal.throwIfAborted();
        await prepared.commit();
        remoteBootRef.current = null;
      } catch (error) { await prepared.dispose(); throw error; }
    })().catch((error: unknown) => {
      if (controller.signal.aborted) return;
      setMeta(null);
      setConnectError({ kind: 'raw', text: error instanceof Error ? error.message : String(error) });
    });
    return () => { controller.abort(); };
  }, [client, selection?.source, scopeAdapter]);

  const restoreLocal = useCallback(async (signal = new AbortController().signal) => {
    const instance = localClientRef.current;
    const priorSelection = selectionRef.current;
    const attempt = sshAttemptRef.current;
    const homeId = priorSelection?.source === 'remote'
      ? host.activeSpace === undefined ? 'main' : parseActiveSpacePayload(await host.activeSpace())?.homeId ?? 'main'
      : activeSpace()?.homeId ?? 'main';
    const localTargetScopeId = localSelectionRef.current?.scopeId ?? 'local';
    const prepared = await scopeAdapter.prepare({ homeId, scopeId: localTargetScopeId }, signal);
    try {
      signal.throwIfAborted();
      if (instance !== localClientRef.current || priorSelection !== selectionRef.current || attempt !== sshAttemptRef.current) {
        throw new DOMException('Local connection restoration was superseded.', 'AbortError');
      }
      await prepared.commit();
    } catch (error) { await prepared.dispose(); throw error; }
  }, [scopeAdapter, host]);
  const activateLocal = useCallback(() => {
    if (meta !== null && client !== null) {
      if (selectionRef.current?.source === 'remote') {
        void (async () => {
          const homeId = host.activeSpace === undefined ? 'main' : parseActiveSpacePayload(await host.activeSpace())?.homeId ?? 'main';
          await requestScopeNavigation({ homeId, scopeId: localSelectionRef.current?.scopeId ?? 'local' });
        })().catch(() => undefined);
      } else void requestScopeNavigation({ scopeId: 'local' }).catch(() => undefined);
      return;
    }
    sshAttemptRef.current += 1;
    connectionEpochRef.current += 1;
    const ssh = connectedSshProfileRef.current;
    connectedSshProfileRef.current = null;
    if (ssh !== null) void host.connection.disconnectSshProfile?.(ssh.id, ssh.tunnelId).catch(() => undefined);
    setMeta(null);
    setConnectError(null);
    setSelection(localSelectionRef.current);
    if (localSelectionRef.current === null && desktopRuntime) retryDesktopBoot();
  }, [meta, client, host, desktopRuntime, retryDesktopBoot]);
  const activateSshProfile = useCallback(async (id: string, token: string) => {
    if (adapterActiveRef.current.client !== null && adapterActiveRef.current.selection !== null) {
      await requestScopeNavigation({ scopeId: `ssh:${id}`, token });
      return;
    }
    // A cold connect has no source visit to push. The normal SSH handshake still
    // runs, but requires a fresh token from the existing connect form.
    if (!host.connection.connectSshProfile || !host.connection.listSshProfiles) {
      throw new Error('SSH connections are available only in the desktop application.');
    }
    const attempt = ++sshAttemptRef.current;
    const profiles = await host.connection.listSshProfiles();
    const profile = profiles.find((entry) => entry.id === id);
    if (!profile) throw new Error('SSH profile no longer exists.');
    if (!profile.serverHomeId || !profile.remotePort || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
      throw new Error('Set the remote Kiki port, expected home ID and bearer token first.');
    }
    const resolved = await host.connection.connectSshProfile(id, token);
    if (attempt !== sshAttemptRef.current) {
      if (resolved.tunnelId) void host.connection.disconnectSshProfile?.(id, resolved.tunnelId).catch(() => undefined);
      return;
    }
    let url: URL | null;
    try { url = new URL(resolved.config.url); } catch { url = null; }
    if (url?.protocol !== 'http:' || url.hostname !== '127.0.0.1' ||
        url.username || url.password || !url.port || !resolved.tunnelId ||
        resolved.config.token !== token || resolved.serverHomeId !== profile.serverHomeId) {
      if (resolved.tunnelId) void host.connection.disconnectSshProfile?.(id, resolved.tunnelId).catch(() => undefined);
      throw new Error('SSH tunnel endpoint or server home ID could not be verified.');
    }
    connectedSshProfileRef.current = { id, tunnelId: resolved.tunnelId };
    connectionEpochRef.current += 1;
    setMeta(null);
    setConnectError(null);
    setSelection({
      config: resolved.config,
      persist: false,
      source: 'ssh',
      scopeId: `ssh:${id}`,
      profile,
      tunnelId: resolved.tunnelId,
      serverHomeId: resolved.serverHomeId,
      serverInstanceId: resolved.serverInstanceId,
      serverVersion: resolved.serverVersion,
      buildId: resolved.buildId,
      buildChannel: resolved.buildChannel,
    });
  }, [host]);

  const disconnect = useCallback(() => {
    if (selectionRef.current?.source === 'ssh') {
      activateLocal();
      return;
    }
    connectionEpochRef.current += 1;
    clearAppShellCredentialState(window);
    clearStoredConfig();
    if (embeddedAndroid) updateLocalSelection(null);
    setMeta(null);
    setSelection(null);
    setConnectError(null);
    scrubUrl();
  }, [activateLocal, embeddedAndroid, updateLocalSelection]);

  /**
   * Retry a link that did not work.
   *
   * The code is gone from the URL and from memory, so this cannot re-send it;
   * what it does is clear the failure so the ordinary connect form is reachable,
   * which is the only recovery a browser in this state can actually use.
   */
  const retryWebLink = useCallback(() => {
    resetWebAccessBootstrap();
    setWebEntry({ kind: 'none' });
    setWebLinkProblem(undefined);
  }, []);

  const connect = useCallback((next: ConnectionConfig, persist = true) => {
    const prior = selectionRef.current;
    const priorIsStaged = prior?.source === 'app-shell' || (embeddedAndroid && prior?.source === 'local-detection');
    const pairedToken =
      (priorIsStaged ? prior!.config.token.trim() : null) ??
      pairedShellTokenRef.current ??
      readAdoptedShellCredential(window)?.trim() ??
      null;
    const trimmedUrl = next.url.trim();
    const nextUrl = trimmedUrl.replace(/\/+$/, '');
    const currentOrigin = typeof window !== 'undefined' ? window.location.origin.replace(/\/+$/, '') : '';
    const isSameOrigin = nextUrl === '' || nextUrl === currentOrigin;
    const trimmedToken = next.token.trim();
    if (!isValidConnectionUrl(trimmedUrl)) {
      const generation = ++connectionEpochRef.current;
      setClients(null);
      setMeta(null);
      setConnectError({ kind: 'key', key: 'st.conn.urlInvalid' });
      setSelection({
        config: { url: trimmedUrl, token: trimmedToken },
        persist: false,
        source: persist ? 'manual' : 'local-detection',
        scopeId: `direct:${nextUrl}:${generation}`,
      });
      return;
    }
    const reusesPairedToken =
      pairedToken !== null &&
      pairedToken !== '' &&
      (trimmedToken === pairedToken || (priorIsStaged && trimmedToken === ''));

    if (reusesPairedToken) {
      const generation = ++connectionEpochRef.current;
      setConnectError(null);
      setMeta(null);
      if (isSameOrigin) {
        if (embeddedAndroid) {
          const nextLocal: ConnectionSelection = {
            config: { url: trimmedUrl, token: pairedToken },
            persist: false,
            source: 'local-detection',
            scopeId: 'local',
          };
          updateLocalSelection(nextLocal);
          setSelection(nextLocal);
          return;
        }
        const equivalent =
          prior !== null &&
          prior.source === 'app-shell' &&
          prior.config.url.trim().replace(/\/+$/, '') === nextUrl &&
          prior.config.token.trim() === pairedToken;
        setSelection({
          config: { url: trimmedUrl, token: pairedToken },
          persist: false,
          source: 'app-shell',
          scopeId: equivalent ? prior.scopeId : `direct:${nextUrl}:${generation}`,
        });
        return;
      }
      if (embeddedAndroid) updateLocalSelection(null);
      setSelection({
        config: { url: trimmedUrl, token: '' },
        persist: false,
        source: 'local-detection',
        scopeId: `direct:${nextUrl}:${generation}`,
      });
      return;
    }

    if (persist) {
      pairedShellTokenRef.current = null;
      clearAppShellCredentialState(window);
      if (embeddedAndroid) updateLocalSelection(null);
    }
    const generation = ++connectionEpochRef.current;
    const equivalent = prior !== null &&
      prior.config.url.trim().replace(/\/+$/, '') === nextUrl &&
      prior.config.token.trim() === trimmedToken;
    setConnectError(null);
    setMeta(null);
    setSelection({
      config: { url: trimmedUrl, token: trimmedToken },
      persist,
      source: persist ? 'manual' : 'local-detection',
      scopeId: equivalent ? prior.scopeId : `direct:${nextUrl}:${generation}`,
    });
  }, [embeddedAndroid, updateLocalSelection]);

  const adoptShellCredential = useCallback((token: string) => {
    const trimmed = token.trim();
    if (!trimmed) return;
    const current = selectionRef.current;
    if (current?.source === 'web-cookie') {
      clearAppShellCredentialState(window);
      return;
    }
    pairedShellTokenRef.current = trimmed;
    setPairedAuthRevoked(false);
    const currentOrigin = typeof window !== 'undefined' ? window.location.origin.replace(/\/+$/, '') : '';
    const currentUrl = current?.config.url.trim().replace(/\/+$/, '') ?? '';
    const expectedSource = embeddedAndroid ? 'local-detection' : 'app-shell';
    if (
      current !== null &&
      current.source === expectedSource &&
      (currentUrl === '' || currentUrl === currentOrigin) &&
      current.config.token.trim() === trimmed
    ) {
      if (embeddedAndroid && localSelectionRef.current === null) updateLocalSelection(current);
      setConnectError(null);
      setMetaAttempt((attempt) => attempt + 1);
      return;
    }
    const generation = ++connectionEpochRef.current;
    setConnectError(null);
    setMeta(null);
    const next: ConnectionSelection = embeddedAndroid
      ? { config: { url: '', token: trimmed }, persist: false, source: 'local-detection', scopeId: 'local' }
      : { config: { url: '', token: trimmed }, persist: false, source: 'app-shell', scopeId: `direct::${generation}` };
    if (embeddedAndroid) updateLocalSelection(next);
    setSelection(next);
  }, [embeddedAndroid, updateLocalSelection]);

  const retryPairedConnection = useCallback(() => {
    const current = selectionRef.current;
    const currentIsStaged = current?.source === 'app-shell' || (embeddedAndroid && current?.source === 'local-detection');
    const pairedToken =
      (currentIsStaged ? current!.config.token.trim() : null) ??
      pairedShellTokenRef.current ??
      readAdoptedShellCredential(window)?.trim() ??
      null;
    if (!pairedToken) return;
    setPairedAuthRevoked(false);
    setConnectError(null);
    if (currentIsStaged) {
      if (embeddedAndroid && localSelectionRef.current === null && current !== null) updateLocalSelection(current);
      setMetaAttempt((attempt) => attempt + 1);
      return;
    }
    const generation = ++connectionEpochRef.current;
    setMeta(null);
    const next: ConnectionSelection = embeddedAndroid
      ? { config: { url: '', token: pairedToken }, persist: false, source: 'local-detection', scopeId: 'local' }
      : { config: { url: '', token: pairedToken }, persist: false, source: 'app-shell', scopeId: `direct::${generation}` };
    if (embeddedAndroid) updateLocalSelection(next);
    setSelection(next);
  }, [embeddedAndroid, updateLocalSelection]);

  // Settings edits always persist: a connection typed into the settings page
  // is an explicit choice, the same as one typed into the connect screen.
  // Paired `app-shell` provenance is enforced inside `connect()` so neither
  // Settings, ConnectScreen retries, nor undo can persist or forward a paired
  // peer token unless an independent owner credential was provided.
  const applyConnection = useCallback(
    (next: ConnectionConfig) => {
      const current = selectionRef.current;
      if (current?.source === 'ssh' || current?.source === 'remote') return;
      connect(next, true);
    },
    [connect],
  );

  useEffect(() => {
    if (desktopRuntime || vscodeRuntime) return;
    if (selectionRef.current?.source === 'web-cookie') {
      clearAppShellCredentialState(window);
      return;
    }
    return installAppShellCredentialListener(window, ({ token }) => {
      adoptShellCredential(token);
    });
  }, [desktopRuntime, vscodeRuntime, adoptShellCredential]);

  const value = useMemo<ConnectionValue | null>(() => {
    if (config === null || client === null || klient === null || socket === null || meta === null) return null;
    const activeRecovery = selection?.source === 'desktop' && desktopRecoveryRef.current?.client === client
      ? desktopRecoveryRef.current
      : null;
    const resolvedSpaceKey =
      connectionId === null
        ? (activeSpace()?.homeId ?? meta.current_space_id ?? spaceKey)
        : spaceKey;
    const resolvedLocalSpaceKey =
      bootLocalSpaceRef.current?.homeId
      ?? (connectionId === null ? resolvedSpaceKey : 'main');
    const resolvedLocalScopeId =
      localSelection?.scopeId
      ?? localSelectionRef.current?.scopeId
      ?? (selection?.source !== 'remote' && selection?.source !== 'ssh' ? scopeId : 'local');
    return {
      connectionId, connectionSource: selection?.source ?? null, spaceKey: resolvedSpaceKey, localSpaceKey: resolvedLocalSpaceKey, localScopeId: resolvedLocalScopeId, localServerHomeId: selection?.source === 'remote' ? undefined : meta.server_home_id, scopeId, connectionRef: activeConnectionRef, sshLabel: selection?.profile?.label ?? null,
      activateSshProfile, activateLocal, restoreLocal, scopeAdapter,
      hasRetainedSession: (sessionId) => controllersRef.current.hasRetained(sessionId, client),
      needsScopeReload, clearScopeReload,
      config, client, localClient, klient, socket, meta, wsStatus, wsBannerSuppressed,
      recovery: activeRecovery === null || (activeRecovery.phase === 'checking' && wsBannerSuppressed)
        ? undefined
        : { status: activeRecovery.phase === 'blocked' ? 'blocked' : 'retrying', failure: desktopFailure },
      nudge: nudgeConnection,
      disconnect, applyConnection,
    };
  }, [connectionId, connectionSource, spaceKey, scopeId, localSelection?.scopeId, activeConnectionRef, selection?.source, selection?.profile?.label, activateSshProfile, activateLocal, restoreLocal, scopeAdapter, needsScopeReload, clearScopeReload, config, client, localClient, klient, socket, meta, wsStatus, wsBannerSuppressed, desktopFailure, nudgeConnection, disconnect, applyConnection]);

  const connectErrorText =
    connectError === null
      ? null
      : connectError.kind === 'key'
        ? translate(locale, connectError.key, connectError.params)
        : connectError.text;
  // In desktop mode every failure (attach, spawn, early exit, timeout, /meta)
  // goes to the dedicated failure card; the browser URL/token form is not an
  // actionable recovery path for the native shell.
  const desktopFailureView = selection?.source === 'ssh'
    ? connectErrorText === null ? null : { message: connectErrorText, stderrTail: [], logPath: null }
    : desktopFailure ??
      (desktopRuntime && connectErrorText !== null
        ? { message: connectErrorText, stderrTail: [], logPath: null }
        : null);

  const canRetryPaired =
    isStagedShellSource(selection?.source) ||
    pairedShellTokenRef.current !== null ||
    readAdoptedShellCredential(typeof window !== 'undefined' ? window : undefined) !== null;

  return (
    <ConnectionContext.Provider value={value}>
      {value !== null ? (
        <QueryClientProvider client={queryClient}>
          <ControllerRegistryContext.Provider value={controllersRef.current}>
            {children}
          </ControllerRegistryContext.Provider>
        </QueryClientProvider>
      ) : (
        <ConnectScreen
          initial={
            isStagedShellSource(selection?.source)
              ? { url: config?.url ?? '', token: '' }
              : (config ?? { url: '', token: '' })
          }
          connecting={desktopBoot !== null || (config !== null && connectError === null)}
          error={desktopRuntime ? null : connectErrorText}
          onConnect={connect}
          onBack={desktopRuntime ? undefined : config !== null ? disconnect : undefined}
          desktopBoot={desktopBoot}
          desktopFailure={desktopFailureView}
          onRetryDesktop={retryDesktopBoot}
          onCancelDesktopBoot={cancelDesktopBoot}
          onConnectSsh={activateSshProfile}
          onSwitchLocal={selection?.source === 'ssh' ? activateLocal : undefined}
          sshProfile={selection?.source === 'ssh' ? selection.profile : undefined}
          webLink={webLinkProblem}
          onRetryWebLink={retryWebLink}
          onRetryPaired={canRetryPaired ? retryPairedConnection : undefined}
          pairedAuthRevoked={pairedAuthRevoked}
        />
      )}
    </ConnectionContext.Provider>
  );
}

const ControllerRegistryContext = createContext<ControllerRegistry | null>(null);
export const ControllerRegistryProvider = ControllerRegistryContext.Provider;

export function useControllerRegistry(): ControllerRegistry {
  const value = useContext(ControllerRegistryContext);
  if (value === null) throw new Error('useControllerRegistry outside provider');
  return value;
}

export function useOptionalControllerRegistry(): ControllerRegistry | null {
  return useContext(ControllerRegistryContext);
}

export function ConnectionScope({ value, children }: { readonly value: ConnectionValue; readonly children: ReactNode }) {
  return <ConnectionContext.Provider value={value}>{children}</ConnectionContext.Provider>;
}

export function useConnection(): ConnectionValue {
  const value = useContext(ConnectionContext);
  if (value === null) throw new Error('useConnection used before connecting');
  return value;
}

/**
 * Non-throwing variant for overlays (media preview, lightbox) that can also
 * render in tests or outside a live connection; features needing the client
 * degrade to a disabled state when this returns null.
 */
export function useOptionalConnection(): ConnectionValue | null {
  return useContext(ConnectionContext);
}
