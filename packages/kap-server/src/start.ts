import { installStdioEpipeGuard } from './lib/stdioGuard';
import {
  bootstrap,
  drainQueryStoreDisposals,
  drainSessionMetadataWrites,
  drainSessionIndexMirror,
  drainLogCloses,
  ConfigWarning,
  CapabilityChanged,
  Event2,
  HumanControllingError,
  IAgentCollaborationMailboxCleanup,
  IAgentLifecycleService,
  IAgentLoopService,
  IAgentPermissionModeService,
  IAppendLogStore,
  IAtomicDocumentStore,
  IBootstrapService,
  IConfigRegistry,
  IConfigService,
  IErrorTelemetryService,
  IEventService,
  IFileSystemStorageService,
  IHostProcessService,
  ILogService,
  IMcpOAuthService,
  IMemoryScopes,
  IMemoryStore,
  IMeshLeaseStore,
  ISessionApprovalService,
  ISessionIndex,
  ISessionIndexMirror,
  ISessionActivityView,
  ISessionInteractionService,
  MAIN_AGENT_ID,
  StaleEpochError,
  getLiveSessionById,
  ICapabilityService,
  IPluginService,
  IPluginHostService,
  IPluginUsageService,
  resolvePluginMarketplaceSource,
  IHomeRuntimeService,
  ISessionManager,
  ISessionMetadata,
  IWorkAdmissionService,
  IWorktreeService,
  IThreadCommunicationService,
  IThreadMailboxStore,
  IWorkspaceService,
  PluginChanged,
  IRoomService,
  logSeed,
  resolveConfigPath,
  resolveKikiHome,
  resolveLoggingConfig,
  type ConfigDiagnostic,
  type Scope,
  type ScopeSeed,
} from '@kiki/agent-core-v2';
import { IFlagService } from '@kiki/agent-core-v2/app/flag/flag';
import { IPersonaStore } from '@kiki/agent-core-v2/app/persona/personaStore';
import { panelBoardSeeds } from './transport/klient/panelBoardSeeds';
import { historyArchiveSeed } from './services/historyArchive';
import { historyDirectorySeed } from './services/history/historyDirectory';
import { HistoryNavigation } from './services/history/historyNavigation';
import './services/historyTools';
import { NotificationService } from './services/notifications/notificationService';
import { RelayTunnelService } from './services/relayTunnel/relayTunnelService';
import { P2pHelperSupervisor } from './services/p2p/helperSupervisor';
import { P2pCoordinator } from './services/p2p/coordinator';
import { EXTERNAL_DELEGATION_FLAG_ID } from '@kiki/agent-core-v2/session/externalDelegation/flag';
import {
  createKimiDefaultHeaders,
  type KimiHostIdentity,
} from '@kiki/oauth';
import { createAsyncApiDocument, CONNECTION_PROTOCOL, type ExternalDelegationState } from '@kiki/protocol';
import { readBoundedJsonBody } from '@kiki/klient/transports/http/bounded-body';
import Fastify, { type FastifyInstance } from 'fastify';

import { installErrorHandler } from './error-handler';
import { createInstanceRegistry, loadOrCreateServerHomeId, type InstanceRegistration } from './instanceRegistry';
import { transformOpenApiDocument } from './openapi/transforms';
import { registerRequestLogging } from './requestLogging';
import { IAgentBlobCache } from '@kiki/agent-core-v2/agent/blob/agentBlobService';
import { IBlobStore } from '@kiki/agent-core-v2/persistence/interface/blobStore';
import { registerEventLoopDiagnostics } from './services/eventLoopDiagnostics';
import { resolveRequestId } from './request-id';
import { registerApiV1Routes } from './routes/registerApiV1Routes';
import { registerSessionAccessRoutes } from './routes/sessionAccess';
import { registerSessionAccessHandoffRoutes } from './routes/sessionAccessHandoff';
import { isSessionAccessLoopback, registerSessionAccessAdmission, sessionAccessToken } from './services/sessionAccess/access';
import { SessionAccessHandoff } from './services/sessionAccess/handoff';
import { SessionAccessStore, type SessionAccessToken } from './services/sessionAccess/store';
import { registerWebAssetRoutes } from './routes/webAssets';
import {
  createServerLogger,
  type ServerLogger,
  type ServerLogLevel,
} from './services/pinoLoggerService';
import { randomUUID } from 'node:crypto';
import { constants as osConstants, setPriority } from 'node:os';
import { join } from 'node:path';
import type { Socket } from 'node:net';
import type { IncomingMessage } from 'node:http';
import { TLSSocket } from 'node:tls';
import { Readable, type Duplex } from 'node:stream';

import {
  KLIENT_EVENTS_PATH,
  registerKlientHttp,
} from './transport/klient/registerKlientHttp';
import { PeerBridgeRegistry } from './transport/klient/peerBridgeSocket';
import {
  ConnectionRegistry,
  type IConnectionRegistry,
} from './transport/ws/connectionRegistry';
import { extractWsBearerToken } from './transport/ws/bearerProtocol';
import { SessionEventBroadcaster } from './transport/ws/v1/sessionEventBroadcaster';
import type { ConfigWarningItem } from './transport/ws/v1/events';
import { FsWatchBridge } from './transport/ws/v1/fsWatchBridge';
import { registerWsV1, WS_PATH as WS_PATH_V1 } from './transport/ws/v1/registerWsV1';
import { getServerVersion } from './version';
import { classify } from './security/bindClassify';
import {
  createHostCheck,
  isHostCheckDisabled,
  parseAllowedHosts,
} from './middleware/hostnames';
import { createOriginHook, isOriginAllowed, parseCorsOrigins } from './middleware/origin';
import { createSecurityHeadersHook } from './middleware/securityHeaders';
import { createWireCompressionHook } from './middleware/wireCompression';
import { installReplyResolution } from './middleware/replyResolution';
import { createKimiDeviceId } from '@kiki/oauth';
import { loadOrCreateLocalOwnerToken, matchesLocalOwner } from './services/auth/localOwner';
import { ConnectionAdmission, AdmissionError } from './services/connections/admission';
import { ConnectionAudience, peerAudience, peerGrant, isWebPathAllowed } from './services/connections/audience';
import { RemoteConnectionsChanged } from './services/connections/events';
import { WebAccess, webPrincipal, setWebPrincipal, type WebPrincipal } from './services/webAccess';
import { startWebListener } from './webListener';
import { registerWebAccessRoutes } from './routes/webAccess';
import { desktopPendingWork } from './routes/desktopLifecycle';
import { IWorkspacePersistence } from '@kiki/agent-core-v2/app/workspace/workspacePersistence';
import { registerSpaceThreadBridge, isSpaceThreadBridgeDataRequest, authorizeSpaceThreadBridgeRequest, isPeerRequestBridgeRequest, authorizePeerRequestBridgeRequest, type SpaceThreadBridge } from './services/threadBridge/bridge';
import { OutboundPeerBridgeClient } from './services/threadBridge/outboundPeerBridgeClient';
import { RemoteConnectionManager } from './services/connections/manager';
import { SshRemoteConnector } from './services/sshRemote/connector';
import { CcpTunnelConnector, SystemCcpTunnelRunner } from './services/ccpTunnel/connector';
import { registerRemoteConnectionRoutes, CONNECTION_BROKER_WS } from './routes/remoteConnections';
import {
  createLocalHomeBrokerWsServer,
  isLoopbackLocalHomeMediaPreviewRequest,
  LOCAL_HOME_BROKER_WS,
} from './routes/localHomes';
import { LocalHomeColdError } from './services/localSpaces/localHomeTarget';
import { registerMeshRoutes } from './routes/mesh';
import { registerSyncRoutes } from './routes/sync';
import { registerPortableSpaceRoutes } from './routes/portableSpaces';
import { registerPersonalSyncRoutes } from './routes/personalSync';
import { PersonalSyncEngine } from './services/personalSync/engine';
import { IHostFsWatchService } from '@kiki/agent-core-v2/os/interface/hostFsWatch';
import { SpaceEndpoints } from './services/portableSpace/endpoints';
import { PortableSpaceService } from './services/portableSpace/portableSpaceService';
import { IMcpConfigStore } from '@kiki/agent-core-v2/app/mcpConfig/configStore';
import { IMemoryPersistence } from '@kiki/agent-core-v2/persistence/interface/memoryPersistence';
import {
  createPeerTcpDialer,
  MeshApprovalRejectedError,
  MeshCapabilityDeniedError,
  MeshPeerUnavailableError,
  MeshService,
  requiredCapabilityForOperation,
  type MeshPeerDescriptor,
} from './services/mesh/meshService';
import { createInboundMeshExecutor } from './services/mesh/inboundExecute';
import { SyncService } from './services/sync/syncService';
import { SyncPathForbiddenError } from './services/sync/fileSync';
import { createPluginPanelStreamServer, PLUGIN_PANEL_STREAM_PATH } from './routes/pluginPanelStreams';
import { PeerListeners, directEndpoints, resolvePreferredPeerPort, type PairingHooks } from './services/connections/pairing';
import { loadPeerTlsIdentity } from './services/connections/tlsIdentity';
import { registerHtmlPreviewRoutes } from './routes/htmlPreview';
import { registerHostMediaPreviewRoutes } from './routes/hostMediaPreview';
import { SpaceSummaryProjection } from './services/connections/spaceSummary';
import { resolveLocalSpaceTransport } from './services/connections/localSpace';
import { createAuthHook, isSessionAccessExchange } from './middleware/auth';
import { GuiStoreService } from './services/guiStore/guiStoreService';
import { TranscriptService } from './services/transcript/transcriptService';
import { createAuthFailureLimiter } from './middleware/rateLimit';
import {
  createAuthTokenService,
  type IAuthTokenService,
} from './services/auth/authTokenService';
import { createCredentialValidator } from './services/auth/credentials';
import { resolvePasswordHash } from './services/auth/password';
import { createTokenStore, type TokenStore } from './services/auth/tokenStore';
import { LeaseRegistry } from './services/leaseRegistry';
import {
  ensureExternalDelegationSession,
  externalDelegationAuthorityFromEnv,
  ExternalDelegationBootstrapError,
  type ExternalDelegationAuthorityConfig,
} from './mcp/externalDelegationAuthority';
import { ExternalDelegationSeatManager } from './mcp/externalDelegationSeats';
import { registerKikiMcpHttp } from './mcp/http';
import {
  createCompositeSeatResolver,
  createEnvSeatResolver,
  type SeatResolver,
} from './mcp/seatResolver';
import { ExternalDelegationProcedureHost } from './procedures/externalDelegationHost';
import { registerHarnessMcpBridge } from './mcp/harnessBridge';
import {
  createSeatKlientDelegationAuth,
  registerSeatKlientDelegationRoutes,
} from './procedures/http';
import { registerContextRoutes } from './procedures/contextHttp';

import { drainGlobalSearchDisposals, IGlobalSearchService } from './search/searchService';
import {
  drainModelPricingDisposals,
  IModelPricingService,
} from './pricing/modelPricingService';
import { ExternalClientHost } from './externalClients/host';
import { NativeExternalClientListenerManager } from './externalClients/listenerManager';
import { registerExternalClientRoutes } from './externalClients/routes';
import { authorizeExternalClientToolRequest, isExternalClientToolRequest, registerExternalClientToolRoutes } from './externalClients/toolRoutes';
import { EXTERNAL_CLIENT_FLAG_ID } from './externalClients/flag';
import { UsageExportRuntime } from './usage/export/runtime';
import { registerUsageExportRoutes } from './routes/usageExport';
import { registerProviderQuotaRoutes } from './routes/providerQuota';
import { createProviderQuotaService } from './usage/quota/runtime';
import { abortable } from '@kiki/agent-core-v2/_base/utils/abort';
import { prepareRuntimeMailbox } from '@kiki/agent-core-v2/persistence/backends/sqliteMailbox/runtimeIntegrity';
import { firstViewGate } from './firstView';
import { createMailboxMigrationService } from '@kiki/agent-core-v2/persistence/backends/sqliteMailbox/migration';
import { startStorageMaintenance } from './storageMaintenance';
import { StorageMigrationController, registerStorageMigrationRoutes } from './routes/storageMigration';
import { StorageStartupCleanupError } from './storageStartupCleanup';
import { ManagedWriterOwner } from './runtime/runtimeStore';
import { createUnmanagedRuntimeSwitchOwner, registerRuntimeSwitchRoutes } from './routes/runtimeSwitch';

export interface ServerHostIdentity extends KimiHostIdentity {
  /** Fills the `${product_name}` slot in the base system prompt. Defaults render the CLI text. */
  readonly displayName?: string;
  /** Replaces the `${reply_style_guide}` block in the base system prompt. */
  readonly replyStyleGuide?: string;
}

export interface ServerStartOptions {
  readonly host?: string;
  readonly port?: number;
  readonly homeDir?: string;
  readonly sshManaged?: boolean;
  readonly runtimeManaged?: boolean;
  /**
   * Environment bag handed to the engine bootstrap (`IBootstrapService.getEnv`).
   * Defaults to `process.env`; hosts that need to override engine-level env
   * reads (e.g. an embedded server pinning `KIKI_CODE_REGION_MARKER=off`)
   * pass a merged bag here instead of mutating the host process's env, which
   * would leak the override into every child process the host spawns.
   */
  readonly env?: NodeJS.ProcessEnv;
  /**
   * Plugin marketplace catalog URL for `GET /api/plugins/marketplace`.
   * Takes precedence over `KIKI_PLUGIN_MARKETPLACE_URL` and
   * `[plugins] marketplace_url` in config.toml. An empty or omitted value
   * means the marketplace is unconfigured and is not fetched.
   */
  readonly pluginMarketplaceUrl?: string;
  readonly browserDriverPath?: string;
  readonly configPath?: string;
  readonly modelAccountHomeDir?: string;
  readonly configReadOnly?: boolean;
  readonly userAgentProfileHomeDir?: string;
  /**
   * Override the instance-registry directory — used in tests that need the
   * registry OUTSIDE `homeDir` (e.g. folder-picker fixtures browsing the home
   * dir). Defaults to `<homeDir>/server/instances`.
   */
  readonly instancesDir?: string;
  readonly logLevel?: ServerLogLevel;
  readonly logger?: ServerLogger;
  readonly debugEndpoints?: boolean;
  readonly bindClass?: 'lan' | 'public';
  readonly allowedHosts?: readonly string[];
  readonly corsOrigins?: readonly string[];
  readonly disableHostCheck?: boolean;
  readonly insecureNoTls?: boolean;
  readonly allowRemoteShutdown?: boolean;
  readonly authTokenService?: IAuthTokenService;
  readonly localOwnerToken?: string;
  readonly disableAuth?: boolean;
  readonly sshRemoteConnector?: SshRemoteConnector;
  readonly ccpTunnelConnector?: CcpTunnelConnector;
  /**
   * Custom browser tab title for this web UI instance (the CLI's
   * `--web-title`). Surfaced as `web_title` in `GET /api/meta` so the web
   * UI can distinguish multiple instances on different machines. Instance-level
   * and frozen at boot; omit to let the UI fall back to `<workspace dir> | Kiki`.
   */
  readonly webTitle?: string;
  readonly explicitExitPath?: string;
  /**
   * Optional *additional* credential accepted on the RPC surface (debug REST +
   * WebSocket) alongside the persistent bearer token. Never required and never
   * the only gate: the persistent token always protects the RPC surface. Leave
   * unset unless a second, distinct RPC credential is genuinely needed.
   */
  readonly rpcToken?: string;
  /** Operator-owned authority for the experimental external-delegation edge. */
  readonly externalDelegation?: ExternalDelegationAuthorityConfig;
  readonly idleExitMs?: number;
  readonly leaseTtlMs?: number;
  readonly sessionAccessClock?: () => number;
  readonly sessionAccessPresenceGraceMs?: number;
  readonly mcpSeatResolver?: SeatResolver;
  /** Extra scope seeds applied at bootstrap (e.g. a host-provided `ISessionModelResolver`). */
  readonly seeds?: ScopeSeed;
  /**
   * Identity of the host product embedding the server: feeds the engine's
   * `bootstrap()` client identity, the default outbound request headers
   * (User-Agent + `X-Msh-*` via `createKimiDefaultHeaders`), and the session
   * export manifest. Applied to every agent and request the server hosts —
   * required, so every host states its own product name, version, and
   * platform explicitly.
   */
  readonly hostIdentity: ServerHostIdentity;
  /**
   * Explicit skill directories for this process (v1's SDK `skillDirs`): when
   * non-empty, default user / project skill discovery is skipped and these
   * directories serve as the user skill source for every session. Applied to
   * all sessions the server hosts — for embedding hosts, not per-session use.
   */
  readonly skillDirs?: readonly string[];
  readonly userSkillDir?: string;
  readonly osHomeDir?: string;
  /**
   * Directory of the built Kimi web UI. When set, `GET /` and the
   * `/*` SPA fallback serve these assets (auth-exempt, matching v1). Omit to run
   * the API server without the web UI.
   */
  readonly webAssetsDir?: string;
  /**
   * Engine version, reported as `server_version` (GET /api/meta), in the
   * OpenAPI document, and in the lock / instance registry. Defaults to
   * kap-server's own package version; the host product version travels in
   * `hostIdentity.version` instead.
   */
  readonly serverVersion?: string;
  readonly buildId?: string;
  readonly buildChannel?: string;
  readonly allowLoopbackSubscriptions?: boolean;
  readonly onFirstViewReady?: () => void;
}

export interface ServerExitReceipt {
  readonly operationId: string;
  readonly owner: 'backend';
  readonly exitReason: 'normal' | 'idle' | 'requested' | 'cleanup_failed';
  readonly callerOutcome: 'resolved' | 'rejected';
  readonly cleanupOutcome: 'closed' | 'cleanup_failed' | 'unknown';
  readonly resourcesBefore?: number;
  readonly resourcesAfter?: number;
  readonly failureDomain?: 'persistence' | 'cleanup';
  readonly errorCode?: string;
  readonly errorName?: string;
  readonly errorMessage?: string;
  readonly settledAt: number;
}

export interface ServerCleanupStep {
  readonly run: () => void | Promise<void>;
  readonly durable?: boolean;
}

export interface ServerCleanupFailure {
  readonly error: unknown;
  readonly durable: boolean;
}

export async function collectServerCleanupFailures(
  steps: readonly ServerCleanupStep[],
): Promise<readonly ServerCleanupFailure[]> {
  const failures: ServerCleanupFailure[] = [];
  for (const step of steps) {
    try {
      await step.run();
    } catch (error) {
      failures.push({ error, durable: step.durable === true || isServerPersistenceFailure(error) });
    }
  }
  return failures;
}

function isServerPersistenceFailure(error: unknown): boolean {
  if (error instanceof AggregateError) return error.errors.some(isServerPersistenceFailure);
  const code = (error as { readonly code?: unknown } | undefined)?.code;
  return typeof code === 'string' && (code.startsWith('storage.') || code.startsWith('persistence.'));
}

function flattenServerCleanupErrors(error: unknown): readonly unknown[] {
  return error instanceof AggregateError
    ? error.errors.flatMap((nested) => flattenServerCleanupErrors(nested))
    : [error];
}

export function selectServerCleanupError(failures: readonly ServerCleanupFailure[]): unknown {
  const errors = failures.flatMap((failure) => flattenServerCleanupErrors(failure.error));
  const durableFailure = failures.find((failure) => failure.durable);
  return errors.find(isServerPersistenceFailure) ??
    (durableFailure === undefined ? errors[0] : flattenServerCleanupErrors(durableFailure.error)[0]);
}

export interface ServerSessionCleanupInput {
  readonly listSessions: () => readonly { readonly id: string }[];
  readonly isEphemeral: (sessionId: string) => boolean;
  readonly readWorktreeId: (sessionId: string) => Promise<string | undefined>;
  readonly closeSession: (sessionId: string) => Promise<void>;
  readonly removeWorktree: (worktreeId: string) => Promise<void>;
}

const SERVER_SESSION_CLEANUP_CONCURRENCY = 8;

export async function cleanupServerSessions(
  input: ServerSessionCleanupInput,
): Promise<readonly ServerCleanupFailure[]> {
  const sessions = [...input.listSessions()];
  if (sessions.length === 0) return [];
  const perSessionFailures = Array.from<ServerCleanupFailure[] | undefined>({ length: sessions.length });
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(SERVER_SESSION_CLEANUP_CONCURRENCY, sessions.length) },
    async () => {
      while (cursor < sessions.length) {
        const index = cursor++;
        const session = sessions[index]!;
        let worktreeId: string | undefined;
        try {
          if (input.isEphemeral(session.id)) worktreeId = await input.readWorktreeId(session.id);
          await input.closeSession(session.id);
        } catch (error) {
          perSessionFailures[index] = [{ error, durable: isServerPersistenceFailure(error) }];
          continue;
        }
        if (worktreeId === undefined) continue;
        try {
          await input.removeWorktree(worktreeId);
        } catch (error) {
          perSessionFailures[index] = [{ error, durable: isServerPersistenceFailure(error) }];
        }
      }
    },
  );
  await Promise.all(workers);
  const failures: ServerCleanupFailure[] = [];
  for (const list of perSessionFailures) {
    if (list !== undefined) failures.push(...list);
  }
  return failures;
}

export interface ServerTurnSummary {
  readonly active: number;
  readonly executing: boolean;
  readonly pendingInteraction: boolean;
}

export interface RunningServer {
  readonly app: FastifyInstance;
  readonly core: Scope;
  readonly broadcaster?: SessionEventBroadcaster;
  readonly connectionRegistry: IConnectionRegistry;
  readonly authTokenService: IAuthTokenService;
  readonly localOwnerToken: string;
  readonly admission: ConnectionAdmission;
  readonly remoteConnections: RemoteConnectionManager;
  readonly serverId: string;
  readonly host: string;
  readonly port: number;
  readonly closed: Promise<void>;
  readonly exitReceipt: Promise<ServerExitReceipt>;
  notifyNetworkChange(state: 'available' | 'lost'): void;
  subscribeTurnSummary(listener: (summary: ServerTurnSummary) => void): () => void;
  cancelActiveTurns(): number;
  close(): Promise<void>;
}

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 58627;

export async function startServer(opts: ServerStartOptions): Promise<RunningServer> {
  installStdioEpipeGuard();
  if (process.platform === 'win32') {
    try {
      setPriority(0, osConstants.priority.PRIORITY_ABOVE_NORMAL);
    } catch {
    }
  }
  const env = opts.env ?? process.env;
  if (!(opts.runtimeManaged ?? (env['KIKI_DESKTOP_BUNDLED'] === '1' || env['KIKI_RUNTIME_MANAGED'] === '1'))) return startServerRuntime(opts);
  const homeDir = resolveKikiHome(opts.homeDir);
  const owner = ManagedWriterOwner.acquire(homeDir, { serverId: randomUUID(), homeId: await loadOrCreateServerHomeId(homeDir),
    pid: process.pid, startedAt: Date.now(), host: opts.host ?? DEFAULT_HOST, port: opts.port ?? DEFAULT_PORT,
    serverVersion: opts.serverVersion ?? getServerVersion(), buildId: opts.buildId ?? env['KIKI_BUILD_ID'], buildChannel: opts.buildChannel ?? env['KIKI_BUILD_CHANNEL'] });
  const attempt: StartupAttempt = {};
  try {
    const running = await startServerRuntime(opts, undefined, attempt, owner);
    owner.update({ serverId: running.serverId, port: running.port, phase: 'ready' });
    const receipt = running.exitReceipt.then(value => { owner.finish(value); return value; });
    void receipt.catch(() => undefined);
    const close = running.close.bind(running);
    return Object.assign(running, {
      exitReceipt: receipt,
      close: async () => { try { await close(); } finally { await receipt; } },
    });
  } catch (error) {
    const completed = new Set<number>();
    const cleanup = async (): Promise<void> => {
      if (attempt.close !== undefined) await attempt.close();
      else {
        const partial = attempt.core;
        const failures = await cleanupStartupSteps([
          { run: () => partial?.accessor.get(IThreadMailboxStore).close() },
          { run: () => partial?.accessor.get(IHomeRuntimeService).close() },
          { run: () => partial?.accessor.get(IPluginHostService).stopAll() },
          { run: () => partial?.dispose() }, { run: () => attempt.release?.() },
        ], completed);
        if (failures.length > 0) throw selectServerCleanupError(failures);
      }
      owner.finish({ operationId: randomUUID(), owner: 'backend', exitReason: 'cleanup_failed', callerOutcome: 'rejected',
        cleanupOutcome: 'closed', resourcesAfter: 0, errorMessage: error instanceof Error ? error.message : String(error), settledAt: Date.now() });
    };
    try { await cleanup(); }
    catch (cleanupError) {
      owner.finish({ operationId: randomUUID(), owner: 'backend', exitReason: 'cleanup_failed', callerOutcome: 'rejected',
        cleanupOutcome: 'cleanup_failed', errorMessage: cleanupError instanceof Error ? cleanupError.message : String(cleanupError), settledAt: Date.now() });
      throw new StorageStartupCleanupError(error, cleanupError, cleanup);
    }
    throw error;
  }
}

interface StartupAttempt { core?: Scope; close?: () => Promise<void>; release?: () => Promise<void>; }

async function cleanupStartupSteps(steps: readonly ServerCleanupStep[], completed: Set<number>): Promise<readonly ServerCleanupFailure[]> {
  for (const [index, step] of steps.entries()) {
    if (completed.has(index)) continue;
    try { await step.run(); completed.add(index); }
    catch (error) { return [{ error, durable: step.durable === true }]; }
  }
  return [];
}

interface StartupContinuation { readonly registration: InstanceRegistration; readonly startedAt: number; readonly releaseListener: () => Promise<void>; readonly signal: AbortSignal }

async function startServerRuntime(opts: ServerStartOptions, continuation?: StartupContinuation, startup?: StartupAttempt, managedOwner?: ManagedWriterOwner): Promise<RunningServer> {
  const shutdownController = new AbortController();
  try { return await bootServer(shutdownController, opts, continuation, startup, managedOwner); }
  catch (error) { shutdownController.abort(); throw error; }
}

async function bootServer(shutdownController: AbortController, opts: ServerStartOptions, continuation?: StartupContinuation, startup?: StartupAttempt, managedOwner?: ManagedWriterOwner): Promise<RunningServer> {
  const preparing = <T>(promise: Promise<T>): Promise<T> => continuation === undefined ? promise : abortable(promise, continuation.signal);
  continuation?.signal.throwIfAborted();
  const host = opts.host ?? DEFAULT_HOST;
  const port = opts.port ?? DEFAULT_PORT;
  const homeDir = resolveKikiHome(opts.homeDir);
  if (opts.sshManaged === true && (
    process.platform !== 'linux' || host !== '127.0.0.1' ||
    opts.disableAuth === true || opts.disableHostCheck === true ||
    opts.debugEndpoints === true || opts.authTokenService !== undefined ||
    opts.rpcToken !== undefined || opts.allowRemoteShutdown === true || opts.idleExitMs !== undefined
  )) {
    throw new Error('SSH-managed servers require loopback, persistent bearer authentication, and no debug or idle shutdown');
  }
  const startupT0 = performance.now();
  const startupPhases: Record<string, number> = {};
  const timedPhase = async <T>(name: string, work: () => Promise<T> | T): Promise<T> => {
    const started = performance.now();
    try { return await work(); } finally { startupPhases[name] = Math.round(performance.now() - started); }
  };
  const [serverHomeId, localOwnerToken] = await timedPhase('identity_ms', () => Promise.all([
    loadOrCreateServerHomeId(homeDir, opts.sshManaged === true),
    opts.localOwnerToken !== undefined && opts.localOwnerToken.trim() !== ''
      ? Promise.resolve(opts.localOwnerToken.trim())
      : loadOrCreateLocalOwnerToken(homeDir),
  ]));
  const connectionIdentity = { homeId: serverHomeId, hostId: createKimiDeviceId(homeDir), protocol: CONNECTION_PROTOCOL } as const;
  const serverVersion = opts.serverVersion ?? getServerVersion();
  const logger = opts.logger ?? createServerLogger({ level: opts.logLevel ?? 'info', async: true });
  const admission = new ConnectionAdmission(homeDir, connectionIdentity, opts.disableAuth === true ? 'dangerous_auth_bypass' : undefined, logger);
  const sshRemote = opts.sshRemoteConnector ?? new SshRemoteConnector({ serverVersion });
  const ccpTunnel = opts.ccpTunnelConnector ?? new CcpTunnelConnector(
    new SystemCcpTunnelRunner({
      spawn: (command, args, options) => core.accessor.get(IHostProcessService).spawn(command, args, options),
    }),
    { logger },
  );
  const remoteConnections = new RemoteConnectionManager(homeDir, connectionIdentity, sshRemote, (spaceId, target, signal) => resolveLocalSpaceTransport(core, spaceId, target, signal), logger, ccpTunnel);
  await timedPhase('connections_ready_ms', () => Promise.all([admission.ready(), remoteConnections.ready()]));
  const buildId = opts.buildId ?? process.env['KIKI_BUILD_ID'];
  const buildChannel = opts.buildChannel ?? process.env['KIKI_BUILD_CHANNEL'];
  const startedAt = continuation?.startedAt ?? Date.now();
  const externalDelegation = opts.externalDelegation === undefined
    ? externalDelegationAuthorityFromEnv(process.env)
    : {
        ...opts.externalDelegation,
        sessionOwnership: opts.externalDelegation.sessionOwnership ?? 'dedicated',
      };
  const registry = createInstanceRegistry({
    instancesDir: opts.instancesDir ?? join(homeDir, 'server', 'instances'),
  });
  const registration: InstanceRegistration = continuation?.registration ?? await registry.register({
    pid: process.pid,
    host,
    port,
    startedAt,
    serverVersion,
    buildId,
    buildChannel,
  });
  if (startup !== undefined) startup.release = async () => { await remoteConnections.close(); await registration.release(); };
  if (managedOwner !== undefined) {
    const others = (await registry.listLive()).filter(item => item.serverId !== registration.serverId && Date.now() - item.heartbeatAt < 45_000);
    managedOwner.update({ serverId: registration.serverId, warnings: others.length === 0 ? [] : [{ code: 'other_home_instances', serverIds: others.map(item => item.serverId) }] });
    if (others.length > 0) logger.warn({ server_ids: others.map(item => item.serverId), home_dir: homeDir }, 'other servers in this home still have a recent heartbeat');
  }
  const exposureClass = classify(host, { bindClass: opts.bindClass });
  if (exposureClass !== 'loopback' && opts.insecureNoTls !== true) {
    await registration.release();
    throw new Error(
      `Refusing to bind ${host} (${exposureClass}) without TLS; terminate TLS at a reverse proxy or pass --insecure-no-tls.`,
    );
  }
  const enableShutdown = exposureClass === 'loopback' || opts.allowRemoteShutdown === true;
  const enableTerminals = exposureClass === 'loopback';
  const debugEndpoints = exposureClass === 'loopback' && opts.debugEndpoints === true;
  const authFailureLimiter =
    exposureClass === 'loopback' ? undefined : createAuthFailureLimiter({ logger });

  if (startup !== undefined) startup.release = async () => { authFailureLimiter?.dispose(); await remoteConnections.close(); await registration.release(); };
  const configPath = resolveConfigPath({ homeDir, configPath: opts.configPath });
  const guiStore = new GuiStoreService(homeDir, logger);
  let authTokenService: IAuthTokenService;
  let managedTokenStore: TokenStore | undefined;
  const authPhaseStarted = performance.now();
  let passwordConfigured = false;
  if (opts.authTokenService !== undefined) {
    authTokenService = opts.authTokenService;
  } else {
    const [tokenStore, passwordHash] = await Promise.all([
      createTokenStore(homeDir, { managed: opts.sshManaged === true }),
      opts.sshManaged === true ? Promise.resolve(undefined) : resolvePasswordHash(),
    ]);
    managedTokenStore = tokenStore;
    passwordConfigured = passwordHash !== undefined;
    authTokenService = createAuthTokenService({ tokenStore, passwordHash });
  }
  startupPhases['auth_ms'] = Math.round(performance.now() - authPhaseStarted);
  const validateCredential = createCredentialValidator(authTokenService, opts.rpcToken);
  const firstView = firstViewGate(shutdownController.signal);
  try {
    await timedPhase('mailbox_ready_ms', () => {
      const verification = prepareRuntimeMailbox(homeDir, firstView.after, shutdownController.signal);
      void verification?.catch((error: unknown) => {
        if (!shutdownController.signal.aborted) logger.error({ error }, 'mailbox integrity check failed; writes blocked');
      });
    });
  }
  catch (error) {
    authFailureLimiter?.dispose();
    if (continuation !== undefined) { await remoteConnections.close(); throw error; }
    return startStorageMaintenance({ options: opts, homeDir, serverHomeId, serverVersion, startedAt, host, port, registration,
      authTokenService, validateCredential, localOwnerToken, admission, remoteConnections, logger, enableShutdown, managedOwner,
      service: createMailboxMigrationService(homeDir),
      startNormal: async (boundPort, sharedRegistration, releaseListener, signal) => {
        const attempt: StartupAttempt = {};
        try { return await startServerRuntime({ ...opts, port: boundPort }, { registration: sharedRegistration, startedAt, releaseListener, signal }, attempt, managedOwner); }
        catch (error) {
          const startupError = signal.aborted ? signal.reason : error instanceof StorageStartupCleanupError ? error.startupError : error;
          const completed = new Set<number>();
          const cleanup = async (): Promise<void> => {
            if (attempt.close !== undefined) { await attempt.close(); return; }
            const partial = attempt.core;
            const failures = await cleanupStartupSteps([
              { run: () => partial?.accessor.get(IThreadMailboxStore).close() },
              { run: () => partial?.accessor.get(IHomeRuntimeService).close() },
              { run: () => partial?.accessor.get(IPluginHostService).stopAll() },
              { run: () => partial?.dispose() }, { run: () => attempt.release?.() },
            ], completed);
            if (failures.length > 0) throw selectServerCleanupError(failures);
          };
          try { await cleanup(); }
          catch (cleanupError) { throw new StorageStartupCleanupError(startupError, cleanupError, cleanup); }
          throw startupError;
        }
      },
    });
  }
  const audience = new ConnectionAudience(admission, localOwnerToken, validateCredential, () => core.accessor.get(IBootstrapService).spaceId ?? 'main');
  let threadBridge: SpaceThreadBridge | undefined;
  let outboundPeerBridge: OutboundPeerBridgeClient | undefined;
  let closePeerBridgeSockets: () => Promise<void> = async () => {};
  const logging = resolveLoggingConfig({ homeDir, env: process.env });
  let locator: HistoryNavigation | undefined;
  const navigation = (): HistoryNavigation => locator ??= new HistoryNavigation(
    join(homeDir, 'server', 'history-navigation.sqlite'), transcriptService,
  );
  const bootstrapStarted = performance.now();
  const { app: core } = bootstrap(
    {
      homeDir,
      osHomeDir: opts.osHomeDir,
      configPath,
      modelAccountHomeDir: opts.modelAccountHomeDir,
      configReadOnly: opts.configReadOnly,
      userAgentProfileHomeDir: opts.userAgentProfileHomeDir,
      env: managedOwner === undefined ? opts.env : { ...(opts.env ?? process.env), KIKI_RUNTIME_MANAGED: '1' },
      clientIdentity: opts.hostIdentity,
      args: {
        requestHeaders: createKimiDefaultHeaders({
          homeDir: opts.modelAccountHomeDir ?? homeDir,
          ...opts.hostIdentity,
        }),
        skillDirs: opts.skillDirs,
        browserDriverPath: opts.browserDriverPath,
        userSkillDir: opts.userSkillDir,
        displayName: opts.hostIdentity.displayName,
        replyStyleGuide: opts.hostIdentity.replyStyleGuide,
      },
    },
    [...logSeed(logging), ...panelBoardSeeds(() => core),
      ...historyArchiveSeed(() => core, () => transcriptService, navigation),
      ...historyDirectorySeed(() => core, () => transcriptService, navigation), ...(opts.seeds ?? [])],
  );

  startupPhases['bootstrap_ms'] = Math.round(performance.now() - bootstrapStarted);
  if (startup !== undefined) startup.core = core;
  const pluginReady = timedPhase('plugin_host_ready_ms', () => core.accessor.get(IPluginHostService).ready.catch((error: unknown) => {
    logger.warn({ err: error, event_type: 'plugin_app_activation_failed' }, 'An App plugin could not start; open its settings to recover');
  }));

  if (exposureClass !== 'loopback') {
    logger.warn(
      { host, exposureClass },
      'binding non-loopback host without TLS — use a reverse proxy or tunnel in production',
    );
    if (!passwordConfigured) {
      logger.warn(
        { host, exposureClass },
        'binding non-loopback host with token-only auth (no KIKI_PASSWORD) — the bearer token printed in the startup banner is the only credential protecting this server',
      );
    }
  }
  await Promise.all([
    timedPhase('config_ready_ms', () => preparing(core.accessor.get(IConfigService).ready)),
    timedPhase('pricing_ready_ms', () => preparing(core.accessor.get(IModelPricingService).ready)),
  ]);
  const externalClients = new ExternalClientHost(core);
  const externalClientListener = new NativeExternalClientListenerManager(externalClients);
  if (core.accessor.get(IFlagService).enabled(EXTERNAL_CLIENT_FLAG_ID)) {
    await timedPhase('external_clients_ms', async () => {
      await preparing(externalClients.initialize());
      await preparing(externalClientListener.initialize());
    });
  }

  const runPostListenWarmup = async (): Promise<void> => {
    try {
      await core.accessor.get(ISessionIndex).prepare();
    } catch (error) {
      if (shutdownController.signal.aborted) return;
      logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'session index prepare failed; list requests remain unavailable until recovery',
      );
    }
    if (shutdownController.signal.aborted) return;

    try {
      await core.accessor.get(IWorkspaceService).list();
    } catch (error) {
      if (shutdownController.signal.aborted) return;
      logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'workspace catalog startup sync failed',
      );
    }
  };

  const app = Fastify({
    routerOptions: { maxParamLength: 2048 },
    loggerInstance: logger,
    disableRequestLogging: true,
    genReqId: (req) => resolveRequestId(req.headers),
    pluginTimeout: 30_000,
  }) as unknown as FastifyInstance;
  installReplyResolution(app);
  const usageExport = new UsageExportRuntime(core, homeDir);
  app.addHook('preClose', () => usageExport.close());
  const webRequests = new WeakSet<IncomingMessage>();
  const peerRequests = new WeakSet<IncomingMessage>();
  const terminalTransportAllowed = (request: IncomingMessage) => !peerRequests.has(request) ||
    (request.socket instanceof TLSSocket && request.socket.encrypted && peerAudience(request) !== undefined);
  const sessionAccess = new SessionAccessStore(core, opts.sessionAccessClock);
  const sessionAccessHandoff = new SessionAccessHandoff(core, sessionAccess, opts.sessionAccessPresenceGraceMs);
  registerSessionAccessAdmission(app, sessionAccess, localOwnerToken, webRequests, peerRequests);
  app.addHook('preClose', async () => { sessionAccessHandoff.close(); await sessionAccess.flushPersisted(); sessionAccess.close(); });
  registerSessionAccessRoutes(app, core, sessionAccess, registration.serverId, serverVersion);
  let peerListeners: PeerListeners | undefined;
  let peerAdmissionHook: { dispose(): void } | undefined;
  const web = new WebAccess(homeDir, serverHomeId, (input) => {
    if (opts.sshManaged === true || opts.disableAuth === true) throw new AdmissionError(403, 'web_access_unavailable');
    return startWebListener(app, input, webRequests);
  });
  let seatResolver!: SeatResolver;
  const seatDelegationAuth = exposureClass === 'loopback'
    ? createSeatKlientDelegationAuth(() => seatResolver)
    : undefined;
  if (seatDelegationAuth !== undefined) {
    app.addHook('onRequest', async (request, reply) => peerRequests.has(request.raw) ? undefined : seatDelegationAuth.onRequest(request, reply));
  }
  app.server.requestTimeout = 0;
  registerRequestLogging(app);
  registerEventLoopDiagnostics(app, core.accessor.get(ILogService), {
    blobs: core.accessor.get(IBlobStore),
    blobCache: core.accessor.get(IAgentBlobCache),
  });
  app.setValidatorCompiler(() => () => true);
  app.setSerializerCompiler(() => (data) => JSON.stringify(data));
  installErrorHandler(app);
  const hostCheck = createHostCheck({
    boundHost: host,
    extra: opts.sshManaged === true ? [] : [...parseAllowedHosts(process.env), ...(opts.allowedHosts ?? [])],
    disable: opts.sshManaged === true ? false : opts.disableHostCheck ?? isHostCheckDisabled(),
  });
  registerSessionAccessHandoffRoutes(app, {
    core, store: sessionAccess, handoff: sessionAccessHandoff,
    server_id: registration.serverId, server_version: serverVersion,
    canExchange: (request) => isSessionAccessLoopback(request, webRequests, peerRequests) &&
      (hostCheck.isAllowed(request.headers.host) || web.hostAllowed(request.headers.host)),
  });
  const allowedOrigins = opts.sshManaged === true ? [] : opts.corsOrigins ?? parseCorsOrigins();
  app.addHook('onRequest', async (request, reply) => {
    if (isSessionAccessExchange(request)) return;
    if (webRequests.has(request.raw) && (!web.status().enabled || !web.hostAllowed(request.headers.host))) return reply.code(403).send({ code: 40101, msg: 'web_host_not_allowed' });
    if (!web.hostAllowed(request.headers.host)) return hostCheck.onRequest(request, reply);
  });
  const originHook = createOriginHook({ allowedOrigins });
  app.addHook('onRequest', async (request, reply) => isSessionAccessExchange(request) ? undefined : originHook(request, reply));
  const authHook = createAuthHook(authTokenService, {
    bypassSeatDelegation: exposureClass === 'loopback',
    limiter: authFailureLimiter,
    validateCredential,
    authorizeCookie: async (request, reply) => {
      try {
        if (peerRequests.has(request.raw)) throw new AdmissionError(401, 'web_session_required');
        const principal = web.authenticate(request.raw);
        const path = decodeURIComponent(request.url.split(/[?#]/, 1)[0]!);
        if (!isWebPathAllowed(request.method, path) || /^\/api\/local-homes(?:\/|$)/.test(path)) throw new AdmissionError(403, 'local_owner_required');
        setWebPrincipal(request, principal); setWebPrincipal(request.raw, principal);
        reply.header('set-cookie', web.refreshCookie(request.raw));
        const detach = web.attach(principal, () => { request.raw.destroy(); reply.raw.destroy(); });
        reply.raw.once('close', detach);
        return true;
      } catch (error) {
        if (!(error instanceof AdmissionError)) throw error;
        await reply.code(error.status).send({ code: 40101, msg: error.reason }); return false;
      }
    },
    authorizeRequest: async (token, request, reply) => {
      const path = decodeURIComponent(request.url.split(/[?#]/, 1)[0]!);
      if (isExternalClientToolRequest(request.method, path)) return authorizeExternalClientToolRequest(externalClients, token, request, reply);
      if (isSpaceThreadBridgeDataRequest(request)) {
        if (threadBridge === undefined) { await reply.code(503).send({ code: 40101, msg: 'bridge_unavailable' }); return false; }
        return authorizeSpaceThreadBridgeRequest(threadBridge, token, request, reply);
      }
      if (isPeerRequestBridgeRequest(request)) {
        return authorizePeerRequestBridgeRequest(admission, validateCredential, token, request, reply);
      }
      if (/^\/api\/local-homes(?:\/|$)/.test(path)) {
        if (!webRequests.has(request.raw) && !peerRequests.has(request.raw) && matchesLocalOwner(token, localOwnerToken)) return true;
        if (admission.matchBearer(token) !== undefined || await validateCredential(token)) {
          await reply.code(403).send({ code: 40101, msg: 'local_owner_required' });
          return false;
        }
        await reply.code(401).send({ code: 40101, msg: 'Unauthorized' });
        return false;
      }
      const authorized = await audience.authorize(token, request, reply);
      if (authorized && /^\/api\/sessions\/[^/]+\/terminals(?:\/|$)/.test(path) && !terminalTransportAllowed(request.raw)) {
        await reply.code(403).send({ code: 40101, msg: 'local_owner_required' });
        return false;
      }
      return authorized;
    },
  });
  app.addHook('onRequest', async (request, reply) => {
    if (sessionAccessToken(request) !== undefined) return;
    let path: string;
    try { path = decodeURIComponent(request.url.split(/[?#]/, 1)[0]!); } catch { return authHook(request, reply); }
    if (request.method === 'POST' && path === '/api/remote-connections/pair/claim') {
      reply.header('cache-control', 'no-store');
      return;
    }
    if (request.method === 'GET' && path === '/api/remote-connections/handshake' && request.headers.authorization === undefined) {
      const handshakeInspection = admission.inspectHandshakeProof({
        grantId: typeof request.headers['x-kiki-handshake-grant'] === 'string' ? request.headers['x-kiki-handshake-grant'] : undefined,
        nonce: typeof request.headers['x-kiki-handshake-nonce'] === 'string' ? request.headers['x-kiki-handshake-nonce'] : undefined,
        proof: typeof request.headers['x-kiki-handshake-proof'] === 'string' ? request.headers['x-kiki-handshake-proof'] : undefined,
      });
      if (handshakeInspection !== undefined) {
        reply.header('x-kiki-handshake-proof', handshakeInspection.proof);
        reply.header('x-kiki-handshake-status', handshakeInspection.status);
        reply.header('cache-control', 'no-store');
        if (handshakeInspection.status === 'approved' || !webRequests.has(request.raw)) {
          return;
        }
      }
      if (!webRequests.has(request.raw)) {
        reply.header('cache-control', 'no-store');
        return;
      }
    }
    if (path.startsWith('/api/web-access')) reply.header('cache-control', 'no-store');
    if (request.headers.authorization === undefined && !peerRequests.has(request.raw) && ((path === '/api/web-access/session' && request.method === 'GET') || (['/api/web-access/exchange', '/api/web-access/logout'].includes(path) && request.method === 'POST'))) return;
    if ((webRequests.has(request.raw) || peerRequests.has(request.raw)) && path.startsWith('/api/usage/imports/peers/')) return reply.code(403).send({ code: 40101, msg: 'local_owner_required' });
    if (webRequests.has(request.raw) && (/^\/api\/(?:debug|desktop|klient\/delegation|local-homes|mesh|sync)(?:\/|$)/.test(path) || /^\/local-homes(?:\/|$)/.test(path) || path === '/mcp')) return reply.code(403).send({ code: 40101, msg: 'local_owner_required' });
    if (peerRequests.has(request.raw) && (/^\/api\/(?:debug|desktop|klient\/delegation|local-homes|shutdown)(?:\/|$)/.test(path) || /^\/local-homes(?:\/|$)/.test(path) || path === '/mcp')) return reply.code(403).send({ code: 40101, msg: 'local_owner_required' });
    if (
      isLoopbackLocalHomeMediaPreviewRequest(request) &&
      request.headers.authorization === undefined &&
      peerGrant(request.headers) === undefined
    ) {
      return;
    }
    const d24 = /^\/api\/(?:debug|web-access|remote-connections|local-homes|thread-bridges|thread-bridge|usage-export|usage\/imports(?::export)?|external-clients|session-access|storage|mesh|sync|desktop)(?:\/|$)/.test(path);
    if (opts.disableAuth !== true || d24 || peerGrant(request.headers) !== undefined || peerRequests.has(request.raw)) return authHook(request, reply);
  });
  if (opts.disableAuth === true) {
    logger.warn(
      { host, exposureClass },
      'DANGEROUS: legacy REST and WebSocket authentication is disabled; connection management still requires local owner and peer admission is unavailable',
    );
  }
  if (exposureClass !== 'loopback') {
    app.addHook('onSend', createSecurityHeadersHook({ tls: false }));
  }

  app.addHook('onSend', async (request, reply, payload) => {
    if (webPrincipal(request) !== undefined || request.url.startsWith('/api/web-access') || reply.statusCode === 401 || reply.statusCode === 403) reply.header('cache-control', 'no-store');
    reply.header('x-content-type-options', 'nosniff');
    return payload;
  });
  app.addHook('onSend', createWireCompressionHook({ env: opts.env }));
  registerWebAccessRoutes(app, web);
  const storageController = new StorageMigrationController(createMailboxMigrationService(homeDir), 'normal');
  registerStorageMigrationRoutes(app, storageController);
  app.addHook('onClose', () => admission.close());
  app.addHook('onClose', () => storageController.close());
  const unrequestedSockets = new Set<Socket>();
  app.server.on('connection', (socket) => {
    if (shutdownController.signal.aborted) { socket.destroy(); return; }
    unrequestedSockets.add(socket);
    socket.once('close', () => unrequestedSockets.delete(socket));
  });
  const claimSocket = (request: IncomingMessage): void => { unrequestedSockets.delete(request.socket); };
  app.server.on('request', claimSocket);
  app.server.on('upgrade', claimSocket);
  shutdownController.signal.addEventListener('abort', () => {
    for (const socket of unrequestedSockets) socket.destroy();
    unrequestedSockets.clear();
  }, { once: true });
  app.addHook('onResponse', async () => {
    if (!shutdownController.signal.aborted) return;
    setImmediate(() => {
      if (shutdownController.signal.aborted) app.server.closeIdleConnections();
    });
  });
  const leaseRegistry = new LeaseRegistry(opts.leaseTtlMs, Date.now, () => {
    logger.warn({ event_type: 'lease_expiry_cleanup_failed' }, 'lease resource expiry cleanup failed');
  });
  let notifications: NotificationService | undefined;
  let imSessions: import('./services/imSession/bridge').ImSessionBridge | undefined;
  let imPreparation: Promise<import('./services/imSession/bridge').ImSessionBridge> | undefined;
  let imCleanup: (() => Promise<void>) | undefined;
  let imFactoryCleanupReported = false;
  let imInteractionCleanup: (() => void) | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let authMonitor: NodeJS.Timeout | undefined;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  let resolveExitReceipt!: (receipt: ServerExitReceipt) => void;
  const exitReceipt = new Promise<ServerExitReceipt>((resolve) => {
    resolveExitReceipt = resolve;
  });
  let closeReason: ServerExitReceipt['exitReason'] = 'requested';
  let closeFailureDomain: ServerExitReceipt['failureDomain'];
  const lifecycleSessionManager = core.accessor.get(ISessionManager);
  const resourceCount = (): number | undefined => {
    try {
      return lifecycleSessionManager.list().length + admission.activeCount() +
        remoteConnections.activeCount() + connectionRegistry.size() + Number(!shutdownController.signal.aborted);
    } catch {
      return undefined;
    }
  };
  const completedCleanup = new Set<number>();
  let startupComplete = false;
  let desktopLifecycleShutdown = false;
  let appendLogStore: IAppendLogStore | undefined;
  const resolveDesktopStepBudgetMs = (defaultMs: number): number | undefined => {
    if (!desktopLifecycleShutdown) return undefined;
    const raw = Number(process.env['KIKI_DESKTOP_SHUTDOWN_TIMEOUT_MS']);
    return Number.isFinite(raw) && raw > 0 ? Math.min(defaultMs, Math.floor(raw)) : defaultMs;
  };
  const withBoundedShutdownStep = async <T>(
    work: () => Promise<T> | T,
    timeoutMs: number | undefined,
    onExpire?: () => void,
  ): Promise<{ timedOut: boolean; value?: T }> => {
    if (timeoutMs === undefined) return { timedOut: false, value: await work() };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve().then(work).then((value) => ({ timedOut: false, value })),
        new Promise<{ timedOut: true }>((resolve) => {
          timer = setTimeout(() => {
            onExpire?.();
            resolve({ timedOut: true });
          }, timeoutMs);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  const doClose = async (): Promise<void> => {
    shutdownController.abort();
    if (idleTimer !== undefined) clearInterval(idleTimer);
    if (authMonitor !== undefined) clearInterval(authMonitor);
    const steps: ServerCleanupStep[] = [
      { run: () => outboundPeerBridge?.close() },
      { run: () => { peerAdmissionHook?.dispose(); return peerListeners?.close(); } },
      { run: () => web.close() },
      { run: () => externalClientListener.close() },
      { run: () => externalClients.close() },
      { run: () => leaseRegistry.dispose() },
      { run: () => closePeerBridgeSockets() },
      { run: () => withBoundedShutdownStep(
        () => app.close(),
        resolveDesktopStepBudgetMs(1_000),
        () => {
          app.server.closeIdleConnections?.();
          app.server.closeAllConnections?.();
        },
      ) },
      { run: async () => {
        imInteractionCleanup?.();
        imInteractionCleanup = undefined;
        await withBoundedShutdownStep(async () => {
          try { await imPreparation; }
          catch (error) {
            if (error instanceof StorageStartupCleanupError && !imFactoryCleanupReported) {
              imFactoryCleanupReported = true;
              throw error.cleanupError;
            }
          }
          await imCleanup?.();
        }, resolveDesktopStepBudgetMs(1_000));
      } },
      { run: () => withBoundedShutdownStep(() => notifications?.close(), resolveDesktopStepBudgetMs(800)) },
      { run: () => withBoundedShutdownStep(() => core.accessor.get(IThreadCommunicationService).shutdown(), resolveDesktopStepBudgetMs(800)) },
      {
        run: async () => {
          const sessionManager = core.accessor.get(ISessionManager);
          const outcome = await withBoundedShutdownStep(
            () => cleanupServerSessions({
              listSessions: () => sessionManager.list(),
              isEphemeral: (sessionId) => sessionManager.isEphemeral(sessionId),
              readWorktreeId: async (sessionId) => {
                const session = sessionManager.get(sessionId);
                return session === undefined
                  ? undefined
                  : (await session.accessor.get(ISessionMetadata).read().catch(() => undefined))?.worktree?.worktreeId;
              },
              closeSession: async (sessionId) => {
                const closed = await withBoundedShutdownStep(() => sessionManager.close(sessionId), resolveDesktopStepBudgetMs(5_000));
                if (closed.timedOut) {
                  logger.warn({ event_type: 'desktop_session_close_timed_out', sessionId }, 'desktop session close timed out before deadline');
                }
              },
              removeWorktree: async (worktreeId) => {
                const { outcome: rmOutcome } = await core.accessor.get(IWorktreeService).remove(worktreeId);
                if (rmOutcome !== 'removed') logger.warn({ worktreeId, outcome: rmOutcome }, 'temporary session worktree retained on shutdown');
              },
            }),
            resolveDesktopStepBudgetMs(6_500),
          );
          if (outcome.timedOut) {
            logger.warn({
              event_type: 'desktop_session_cleanup_timed_out',
              remainingSessionIds: sessionManager.list().map((session) => session.id),
            }, 'desktop session cleanup timed out before deadline');
            return;
          }
          const failures = outcome.value ?? [];
          if (failures.length > 0) throw new AggregateError(failures.map((failure) => failure.error), 'session cleanup failed');
        },
      },
      {
        run: async () => {
          const outcome = await core.accessor.get(IAgentCollaborationMailboxCleanup).shutdown({
            timeoutMs: resolveDesktopStepBudgetMs(800),
          });
          if (outcome.timedOut) {
            logger.warn({
              event_type: 'desktop_mailbox_cleanup_timed_out',
              sessionIds: outcome.pendingSessionIds,
            }, 'desktop agent collaboration mailbox cleanup timed out before deadline');
          }
        },
      },
    ];
    steps.push(
      { run: () => core.accessor.get(IThreadMailboxStore).close() },
      { run: () => core.accessor.get(IHomeRuntimeService).close() },
      { run: () => roomChangeSubscription.dispose() },
      { run: () => threadDeliverySubscription?.dispose() },
      { run: () => personaChangeSubscription.dispose() },
      { run: () => configWarningSubscription.dispose() },
      { run: () => pluginChangeSubscription.dispose() },
      { run: () => pluginUsageChangeSubscription.dispose() },
      { run: () => pluginUsageApplySubscription.dispose() },
      { run: () => capabilityInstallSubscription.dispose() },
      { run: () => navigationSessionCleanupSubscription.dispose() },
      { run: () => navigationPrivacyCleanupSubscription.dispose() },
      { run: () => authFailureLimiter?.dispose() },
      { run: () => transcriptService.dispose() },
      { run: () => locator?.close() },
      { run: () => drainSessionMetadataWrites(), durable: true },
      { run: () => core.accessor.get(ISessionIndexMirror).drain(), durable: true },
      { run: async () => { await withBoundedShutdownStep(() => core.accessor.get(IMcpOAuthService).shutdown(), resolveDesktopStepBudgetMs(800)); } },
      { run: async () => { await withBoundedShutdownStep(() => core.accessor.get(IPluginHostService).stopAll(), resolveDesktopStepBudgetMs(1_000)); } },
      { run: () => fsWatchBridge.dispose() },
    );
    steps.push({
      run: () => { appendLogStore = core.accessor.get(IAppendLogStore); },
      durable: true,
    });
    steps.push({ run: () => core.dispose() });
    steps.push(
      { run: () => appendLogStore?.drainRetirements(), durable: true },
      { run: () => drainSessionIndexMirror(), durable: true },
      { run: () => drainModelPricingDisposals(), durable: true },
      { run: () => drainGlobalSearchDisposals(), durable: true },
      { run: () => drainQueryStoreDisposals(), durable: true },
      { run: () => drainSessionMetadataWrites(), durable: true },
      { run: () => drainLogCloses(), durable: true },
      { run: () => registration.release() },
    );
    const failures = startup === undefined || startupComplete ? await collectServerCleanupFailures(steps) : await cleanupStartupSteps(steps, completedCleanup);
    if (failures.length === 0) return;
    const primary = selectServerCleanupError(failures);
    closeFailureDomain = failures.some((failure) => failure.durable && flattenServerCleanupErrors(failure.error).includes(primary)) ? 'persistence' : 'cleanup';
    for (const failure of failures) {
      for (const error of flattenServerCleanupErrors(failure.error)) {
        if (error === primary) continue;
        const code = (error as { readonly code?: unknown } | undefined)?.code;
        logger.warn({
          event_type: 'server_cleanup_step_failed',
          durable: failure.durable,
          error_code: typeof code === 'string' ? code : undefined,
          error: error instanceof Error ? error.message : String(error),
        }, 'server cleanup step failed after primary cleanup error');
      }
    }
    throw primary;
  };
  let closeFlight: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closeFlight === undefined) {
      const operationId = randomUUID();
      const resourcesBefore = resourceCount();
      closeFlight = doClose();
      void closeFlight.then(
        () => {
          const resourcesAfter = resourceCount();
          const receipt: ServerExitReceipt = {
            operationId,
            owner: 'backend',
            exitReason: closeReason,
            callerOutcome: 'resolved',
            cleanupOutcome: resourcesAfter === undefined ? 'unknown' : resourcesAfter === 0 ? 'closed' : 'cleanup_failed',
            resourcesBefore,
            resourcesAfter,
            settledAt: Date.now(),
          };
          if (startupComplete) managedOwner?.finish(receipt);
          resolveExitReceipt(receipt);
          resolveClosed();
        },
        (error: unknown) => {
          if (startup !== undefined && !startupComplete) closeFlight = undefined;
          const normalized = error instanceof Error ? error : new Error(String(error));
          const errorCode = (normalized as { readonly code?: unknown }).code;
          const resourcesAfter = resourceCount();
          const receipt: ServerExitReceipt = {
            operationId,
            owner: 'backend',
            exitReason: 'cleanup_failed',
            callerOutcome: 'rejected',
            cleanupOutcome: 'cleanup_failed',
            resourcesBefore,
            resourcesAfter,
            failureDomain: closeFailureDomain ?? (isServerPersistenceFailure(normalized) ? 'persistence' : 'cleanup'),
            errorCode: typeof errorCode === 'string' ? errorCode : undefined,
            errorName: normalized.name,
            errorMessage: normalized.message,
            settledAt: Date.now(),
          };
          if (startupComplete) managedOwner?.finish(receipt);
          resolveExitReceipt(receipt);
          resolveClosed();
        },
      );
    }
    return closeFlight;
  };

  if (startup !== undefined) startup.close = close;
  const connectionRegistry = new ConnectionRegistry();
  const transcriptService = new TranscriptService({ homeDir, core, logger });
  transcriptService.setHistoryLocatorReader(navigation);
  const broadcaster = new SessionEventBroadcaster({
    eventsDir: join(homeDir, 'server', 'events'),
    core,
    logger,
    transcriptService,
  });
  app.addHook('onClose', () => broadcaster.close());
  const roomChangeSubscription = core.accessor.get(IRoomService).onDidChange((change) => {
    broadcaster.publishRoomChanged(change);
  });
  const threadDeliverySubscription = core.accessor.get(IThreadCommunicationService).onDidChangeMessageDelivery?.((change) => {
    broadcaster.publishThreadMessageDelivery(change);
  });
  class PersonaChanged extends Event2<{ readonly payload: Record<string, never> }> {
    static override readonly type = 'event.persona.changed';
  }
  let personaPublishScheduled = false;
  const personaChangeSubscription = core.accessor.get(IPersonaStore).onDidChange(() => {
    if (personaPublishScheduled) return;
    personaPublishScheduled = true;
    queueMicrotask(() => {
      personaPublishScheduled = false;
      core.accessor.get(IEventService).publish(new PersonaChanged({ payload: {} }));
    });
  });
  const fsWatchBridge = new FsWatchBridge({ core, logger });

  const configService = core.accessor.get(IConfigService);
  const publishConfigWarnings = (diagnostics: readonly ConfigDiagnostic[]): void => {
    const warnings: ConfigWarningItem[] = diagnostics
      .filter((diagnostic) => diagnostic.severity === 'warning')
      .map((diagnostic) =>
        diagnostic.domain === undefined
          ? { message: diagnostic.message }
          : { domain: diagnostic.domain, message: diagnostic.message },
      );
    core.accessor.get(IEventService).publish(new ConfigWarning({ payload: { warnings } }));
  };
  const configWarningSubscription = configService.onDidChangeDiagnostics(publishConfigWarnings);

  const pluginService = core.accessor.get(IPluginService);
  const pluginChangeSubscription = pluginService.onDidReload(() => {
    core.accessor.get(IEventService).publish(new PluginChanged({ payload: {} }));
  });
  const pluginUsage = core.accessor.get(IPluginUsageService);
  const pluginUsageChangeSubscription = pluginUsage.onDidChange(() => {
    core.accessor.get(IEventService).publish(new PluginChanged({ payload: {} }));
  });
  const pluginUsageApplySubscription = pluginUsage.onDidApply(() => {
    core.accessor.get(IEventService).publish(new PluginChanged({ payload: {} }));
  });
  const capabilityService = core.accessor.get(ICapabilityService);
  const capabilityInstallSubscription = capabilityService.onDidChangeInstall((change) => {
    core.accessor.get(IEventService).publish(
      new CapabilityChanged({
        payload: { capability_id: change.id, install: change.install },
      }),
    );
  });
  const navigationSessionCleanupSubscription = core.accessor.get(ISessionManager).onDidDeleteSession?.(({ sessionId }) => {
    void locator?.deleteSession(sessionId).catch(() => undefined);
  }) ?? { dispose: () => {} };
  const navigationPrivacyCleanupSubscription = core.accessor.get(IEventService).subscribe((event) => {
    if (event.type !== 'session.meta.updated') return;
    const payload = (event as { readonly payload?: unknown }).payload as { sessionId?: unknown; patch?: { private?: unknown } } | undefined;
    if (typeof payload?.sessionId === 'string' && payload.patch?.private === true) {
      void locator?.deleteSession(payload.sessionId).catch(() => undefined);
    }
  });
  void configService.ready
    .then(() => {
      if (configService.diagnostics().some((diagnostic) => diagnostic.severity === 'warning')) {
        publishConfigWarnings(configService.diagnostics());
      }
    })
    .catch(() => {
    });

  const imNotificationsStarted = performance.now();
  await preparing(configService.ready);
  notifications = new NotificationService(core, homeDir,
    (sessionId) => broadcaster.isSessionViewed(sessionId),
    () => logger.warn({ event_type: 'notification_operation_failed' }, 'notification operation failed'));
  await preparing(notifications.start());
  const { createImSessionHost } = await preparing(import('./services/imSession/host'));
  imPreparation = createImSessionHost({ core, homeDir, notifications, logger,
    signal: continuation === undefined ? shutdownController.signal : AbortSignal.any([shutdownController.signal, continuation.signal]),
    onCreate: (closeBridge) => { imCleanup = closeBridge; },
  });
  imSessions = await preparing(imPreparation);
  startupPhases['im_notifications_ms'] = Math.round(performance.now() - imNotificationsStarted);
  const startedImSessions = imSessions;
  notifications.setSceneSuppressor((input) => startedImSessions.suppressChannel(input));
  let imInteractionScheduler: ImInteractionSyncScheduler | undefined;
  const imInteractionWakeMethods = new Set<string>([
    'setPolicy', 'paste', 'upsertInstance', 'setListening', 'removeInstance', 'updateBinding', 'removeBinding',
    'confirm', 'dismiss', 'reconcileAdapters', 'seedInstances', 'setServiceDesk', 'setNotificationChannel',
    'removeNotificationChannel',
  ]);
  const imRouteBridge = new Proxy(startedImSessions, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      const bound = (value as (...args: unknown[]) => unknown).bind(target);
      if (typeof prop === 'string' && imInteractionWakeMethods.has(prop)) {
        return (...args: unknown[]) => {
          const result = bound(...args);
          if (result instanceof Promise) {
            return result.finally(() => { imInteractionScheduler?.wake(); });
          }
          imInteractionScheduler?.wake();
          return result;
        };
      }
      return bound;
    },
  });
  const startImInteractionSync = (): void => {
    if (imInteractionScheduler !== undefined) return;
    const intervals = resolveImInteractionSyncIntervals(opts.env ?? process.env);
    const scheduler = new ImInteractionSyncScheduler({
      sync: () => startedImSessions.syncInteractions(),
      isPromptActive: () => hasEngagedImInteractionSession(core, startedImSessions),
      baseIntervalMs: intervals.baseIntervalMs,
      maxIntervalMs: intervals.maxIntervalMs,
      onError: (error) => { logger.warn({ error }, 'IM interaction sync failed'); },
    });
    imInteractionScheduler = scheduler;
    const manager = core.accessor.get(ISessionManager);
    const watchers = new Map<string, { dispose(): void | Promise<void> }>();
    const watchSession = (sessionId: string): void => {
      if (watchers.has(sessionId)) return;
      const session = manager.get(sessionId);
      if (session === undefined) return;
      watchers.set(sessionId, session.accessor.get(ISessionActivityView).onDidChange(() => { scheduler.wake(); }));
    };
    const unwatchSession = (sessionId: string): void => {
      void watchers.get(sessionId)?.dispose();
      watchers.delete(sessionId);
    };
    for (const session of manager.list()) watchSession(session.id);
    const created = manager.onDidCreateSession?.(({ sessionId }) => {
      watchSession(sessionId);
      scheduler.wake();
    });
    const closed = manager.onDidCloseSession?.(({ sessionId }) => {
      unwatchSession(sessionId);
      scheduler.wake();
    });
    const archived = manager.onDidArchiveSession?.(({ sessionId }) => {
      unwatchSession(sessionId);
      scheduler.wake();
    });
    imInteractionCleanup = () => {
      scheduler.stop();
      for (const watcher of watchers.values()) void watcher.dispose();
      watchers.clear();
      void created?.dispose();
      void closed?.dispose();
      void archived?.dispose();
    };
    scheduler.start();
  };
  void firstView.after.then(() => {
    if (shutdownController.signal.aborted) return;
    startImInteractionSync();
  });
  const startedNotifications = notifications;
  core.accessor.get(IPluginHostService).attachOutboundIm({
    capabilities: (signal) => startedNotifications.pluginImCapabilities(signal),
    listRoutes: (signal) => startedNotifications.pluginImRoutes(signal),
    send: (request, signal, caller) => startedNotifications.pluginImSend(request, signal, caller.pluginId),
  });
  const externalDelegationEnabled = core.accessor
    .get(IFlagService)
    .enabled(EXTERNAL_DELEGATION_FLAG_ID);
  let externalDelegationState: ExternalDelegationState = externalDelegationEnabled
    ? { state: 'active' }
    : { state: 'disabled', reason: 'feature_disabled' };
  if (externalDelegationEnabled) {
    try {
      await preparing(ensureExternalDelegationSession(core, externalDelegation));
      if (externalDelegation?.sessionBootstrap !== undefined) {
        await preparing(registration.update({ workspaces: [externalDelegation.sessionBootstrap.workspacePath] }));
      }
    } catch (error) {
      continuation?.signal.throwIfAborted();
      const reason = error instanceof ExternalDelegationBootstrapError
        ? error.reason
        : 'bootstrap_failed';
      const message = error instanceof Error ? error.message : String(error);
      externalDelegationState = { state: 'disabled', reason, message };
      logger.warn(
        { event_type: 'external_delegation_bootstrap_failed', reason },
        'external delegation Session bootstrap failed; disabling the edge and continuing server startup',
      );
    }
  }
  const seatManager = new ExternalDelegationSeatManager(
    core,
    homeDir,
    (workspace) => registration.update({ workspaces: [workspace] }),
  );

  async function registerOpenApi(): Promise<void> {
    const { default: swagger } = await import('@fastify/swagger');
    await app.register(swagger, {
      openapi: {
        info: {
          title: 'Kiki Server API',
          description:
            'REST API for the Kiki local server. All JSON responses are wrapped in a uniform envelope `{ code, msg, data, request_id }`.',
          version: serverVersion,
        },
        tags: [
          { name: 'meta', description: 'Server metadata' },
          { name: 'auth', description: 'Auth readiness & login state' },
          { name: 'models', description: 'Configured model aliases' },
          { name: 'providers', description: 'Configured providers' },
          { name: 'sessions', description: 'Session lifecycle' },
          { name: 'v2-sessions', description: 'Domain-grouped advanced session list query' },
          { name: 'workspaces', description: 'Workspace registry + folder picker' },
          { name: 'messages', description: 'Message history' },
          { name: 'search', description: 'Global message search' },
          { name: 'transcript', description: 'Turn-granular session transcript' },
          { name: 'threads', description: 'Host-qualified peer-thread communication' },
          { name: 'prompts', description: 'Prompt submission & abort' },
          { name: 'approvals', description: 'Approval resolution' },
          { name: 'questions', description: 'Question resolution & dismiss' },
          { name: 'tools', description: 'Tool & MCP server management' },
          { name: 'tasks', description: 'Task management' },
          { name: 'terminals', description: 'PTY terminal sessions' },
          { name: 'fs', description: 'Filesystem operations' },
          { name: 'files', description: 'File upload & download' },
        ],
      },
      transformObject: (documentObject) => {
        if (!('openapiObject' in documentObject)) {
          return documentObject.swaggerObject;
        }
        return transformOpenApiDocument(documentObject.openapiObject as Record<string, unknown>);
      },
    });
  }

  const routesStarted = performance.now();
  await registerOpenApi();
  await app.register(async api => {
    registerExternalClientRoutes(api, externalClients, externalClientListener,
      () => core.accessor.get(IFlagService).enabled(EXTERNAL_CLIENT_FLAG_ID), transcriptService);
    registerExternalClientToolRoutes(api, externalClients,
      () => core.accessor.get(IFlagService).enabled(EXTERNAL_CLIENT_FLAG_ID));
  }, { prefix: '/api' });

  const unmanagedSwitchOwner = managedOwner === undefined && enableShutdown
    ? createUnmanagedRuntimeSwitchOwner({
      serverId: registration.serverId,
      homeId: serverHomeId,
      pid: process.pid,
      startedAt,
      host,
      port,
      serverVersion,
      buildId,
      buildChannel,
    })
    : undefined;
  const switchOwner = managedOwner ?? unmanagedSwitchOwner;
  if (switchOwner !== undefined) registerRuntimeSwitchRoutes(app, {
    admission: core.accessor.get(IWorkAdmissionService), pendingWork: () => desktopPendingWork(core),
  }, switchOwner,
    () => { void close().catch(() => logger.error({ event_type: 'server_close_failed' }, 'server close failed')); }, shutdownController.signal);
  const providerQuota = createProviderQuotaService(core);
  const mintPanelDocument = await registerApiV1Routes(app, core, {
    afterFirstView: firstView.after,
    serverVersion,
    buildId,
    buildChannel,
    serverId: registration.serverId,
    serverHomeId,
    startedAt: new Date(startedAt).toISOString(),
    hostIdentity: opts.hostIdentity,
    debugEndpoints,
    enableShutdown,
    enableTerminals,
    terminalTransportAllowed,
    allowExternalHostDocumentPaths: opts.sshManaged !== true && opts.disableAuth !== true,
    guiStore,
    notifications,
    imSessions: imRouteBridge,
    providerQuota,
    externalClients: core.accessor.get(IFlagService).enabled(EXTERNAL_CLIENT_FLAG_ID) ? externalClients : undefined,
    themesDir: join(homeDir, 'themes'),
    pluginBridgeServerToken: () => authTokenService.getToken(),
    pluginMarketplaceUrl: () =>
      resolvePluginMarketplaceSource({
        optionUrl: opts.pluginMarketplaceUrl,
        envUrl: process.env['KIKI_PLUGIN_MARKETPLACE_URL'],
        configUrl: core.accessor.get(IConfigService).get<{ marketplaceUrl?: string }>('plugins')
          ?.marketplaceUrl,
      }),
    onShutdown: (reason) => {
      if (reason === 'desktop-lifecycle') desktopLifecycleShutdown = true;
      void close().catch(() => logger.error({ event_type: 'server_close_failed' }, 'server close failed'));
    },
    explicitExitPath: opts.explicitExitPath ?? join(homeDir, 'server', 'explicit-exit.json'),
    pid: process.pid,
    shutdownSignal: shutdownController.signal,
    connectionRegistry,
    broadcaster,
    transcriptService,
    leaseRegistry,
    onWorkspaceServed: (workspace) => registration.update({ workspaces: [workspace] }),
    onWorkspaceRemoved: (workspace) => registration.update({ removedWorkspaces: [workspace] }),
    dangerousBypassAuth: opts.disableAuth === true,
    externalDelegation: externalDelegationState,
    apiV2: {
      externalDelegation,
      externalDelegationState,
      seatManager,
      usagePeerTransfer: async (peerId, operation, body, params) =>
        forwardPeerJson(peerId, operation, body, params) as Promise<{ readonly status: number; readonly envelope: { readonly code?: number; readonly msg?: string; readonly data?: unknown } }>,
    },
    webTitle: opts.webTitle,
  });

  const runtimeSeatResolver: SeatResolver = {
    resolve: async (bearer) => (await seatManager.resolveBearer(bearer)) ?? null,
  };
  const envSeatResolver =
    externalDelegation !== undefined && externalDelegationState.state === 'active'
      ? createEnvSeatResolver({
          seatId: `external:${externalDelegation.sessionId}`,
          principalId: externalDelegation.principalId,
          sessionId: externalDelegation.sessionId,
          delegationToken: externalDelegation.token,
        })
      : undefined;
  seatResolver = createCompositeSeatResolver(
    createCompositeSeatResolver(
      exposureClass === 'loopback' ? registerHarnessMcpBridge(core, app) : undefined,
      createCompositeSeatResolver(runtimeSeatResolver, opts.mcpSeatResolver),
    ),
    envSeatResolver,
  );
  const externalDelegationHost = new ExternalDelegationProcedureHost(core);
  if (exposureClass === 'loopback') {
    registerSeatKlientDelegationRoutes(app, externalDelegationHost, seatDelegationAuth!);
    registerContextRoutes(app, core, seatDelegationAuth!);
    registerKikiMcpHttp(app, {
      seatResolver,
      resolveKlient: async (seat) => {
        const { delegationToken: _delegationToken, ...authoritySeat } = seat;
        return externalDelegationHost.klient({
          ...authoritySeat,
          workspacePath:
            seat.workspacePath ??
            (await resolveSeatWorkspacePath(core, seat.sessionId, externalDelegation)),
        });
      },
    });
  }

  const peerBridgeRegistry = new PeerBridgeRegistry();
  const wssKlient = registerKlientHttp(app, core, {
    enableTerminals,
    terminalTransportAllowed,
    sessionViewBroadcaster: broadcaster,
    sessionViewTranscriptService: transcriptService,
    firstView,
    peerBridgeRegistry,
    env: opts.env,
  });
  closePeerBridgeSockets = async () => {
    const sockets = [...wssKlient.peerServer.clients].filter((socket) => socket.readyState === socket.OPEN);
    if (sockets.length === 0) return;
    const closed = Promise.all(sockets.map((socket) => new Promise<void>((resolve) => {
      socket.once('close', () => resolve());
    })));
    for (const socket of sockets) socket.close(1012, 'Service Restart');
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([closed, new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, 1_000);
        timeout.unref();
      })]);
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  };
  if (opts.disableAuth !== true) {
    const { baseHomeDir } = core.accessor.get(IBootstrapService);
    registerHtmlPreviewRoutes(app, core, remoteConnections, {
      allowAutomaticRoot: opts.sshManaged !== true,
      registeredRoots: async () => (await core.accessor.get(IWorkspacePersistence).load())?.workspaces.map(({ root }) => root) ?? [],
      privateHomes: baseHomeDir === undefined ? [homeDir] : [homeDir, baseHomeDir],
      web,
      transcriptService,
    });
    registerHostMediaPreviewRoutes(app, core, transcriptService, opts.sshManaged !== true);
  }
  const peerTls = exposureClass === 'loopback' && opts.sshManaged !== true && opts.disableAuth !== true ? await preparing(loadPeerTlsIdentity(homeDir)) : undefined;
  const bootstrapInfo = core.accessor.get(IBootstrapService);
  const resolveOutboundConnection = (peerId: string) => {
    const records = remoteConnections.list();
    const byId = records.find((record) => record.id === peerId);
    if (byId !== undefined) return byId;
    const matches = records.filter(
      (record) =>
        record.target.hostId === peerId ||
        record.target.homeId === peerId ||
        record.label === peerId,
    );
    return matches.find((record) => record.transport?.kind !== 'peer_socket') ?? matches[0];
  };
  const forwardPeerJson = async <T>(
    peerId: string,
    operation:
      | 'meshInboundExecute'
      | 'syncDeviceKey'
      | 'syncBundleExport'
      | 'syncBundleImport'
      | 'syncCredentialsMerge'
      | 'syncFilesExport'
      | 'syncFilesImport'
      | 'usageImportExport'
      | 'usageImportPut'
      | 'usageImportDelete',
    body?: unknown,
    params?: Record<string, string>,
  ): Promise<{ readonly status: number; readonly envelope: { readonly code?: number; readonly msg?: string; readonly data?: T } }> => {
    const record = resolveOutboundConnection(peerId);
    if (record === undefined) {
      throw new MeshPeerUnavailableError(404, 'peer_not_found', peerId, `Peer '${peerId}' not found`);
    }
    const lease = remoteConnections.lease(record.id);
    const bodyDeadlineMs = operation === 'syncDeviceKey' || operation === 'syncCredentialsMerge' ? 30_000 : 120_000;
    const bodySignal = AbortSignal.any([lease.signal, AbortSignal.timeout(bodyDeadlineMs)]);
    try {
      const response = await remoteConnections.forward(record.id, { operation, body, params }, lease.signal);
      const limitBytes = operation === 'syncFilesExport' || operation === 'syncFilesImport' ? 96 * 1024 * 1024 : 64 * 1024 * 1024;
      const parsed = (await readBoundedJsonBody(response, limitBytes, bodySignal).catch(() => ({}))) as {
        readonly code?: number;
        readonly msg?: string;
        readonly data?: T;
      };
      return { status: response.status, envelope: parsed };
    } finally {
      lease.release();
    }
  };
  const syncService = new SyncService({
    homeDir,
    osHomeDir: bootstrapInfo.osHomeDir,
    configService: core.accessor.get(IConfigService),
    configRegistry: core.accessor.get(IConfigRegistry),
    memoryScopes: core.accessor.get(IMemoryScopes),
    memoryStore: core.accessor.get(IMemoryStore),
    memoryPersistence: core.accessor.get(IMemoryPersistence),
    bootstrap: bootstrapInfo,
    sessionManager: core.accessor.get(ISessionManager),
    sessionIndex: core.accessor.get(ISessionIndex),
    appendLogStore: core.accessor.get(IAppendLogStore),
    storage: core.accessor.get(IFileSystemStorageService),
    workspaceService: core.accessor.get(IWorkspaceService),
    peerTransport: {
      resolvePeerRecipient: async (peerId) => {
        const stored = resolveOutboundConnection(peerId)?.x25519Recipient;
        if (stored !== undefined) return stored;
        const { status, envelope } = await forwardPeerJson<{ readonly recipient?: string }>(peerId, 'syncDeviceKey');
        if (status >= 200 && status < 300 && envelope.code === 0) return envelope.data?.recipient;
        return undefined;
      },
      pushBundle: async (peerId, bundle) => {
        const { status, envelope } = await forwardPeerJson<import('@kiki/protocol').SyncBundleImportReceipt>(
          peerId,
          'syncBundleImport',
          bundle,
        );
        if (status >= 400 || envelope.code !== 0 || envelope.data === undefined) {
          throw new Error(envelope.msg ?? `Peer sync push failed (HTTP ${status})`);
        }
        return envelope.data;
      },
      pullBundle: async (peerId, input) => {
        const { status, envelope } = await forwardPeerJson<import('@kiki/protocol').SyncBundle>(
          peerId,
          'syncBundleExport',
          input,
        );
        if (status >= 400 || envelope.code !== 0 || envelope.data === undefined) {
          throw new Error(envelope.msg ?? `Peer sync pull failed (HTTP ${status})`);
        }
        return envelope.data;
      },
      exportPeerFiles: async (peerId, input) => {
        const { status, envelope } = await forwardPeerJson<import('@kiki/protocol').SyncFilesExportResult>(
          peerId,
          'syncFilesExport',
          input,
        );
        if (status >= 400 || envelope.code !== 0 || envelope.data === undefined) {
          if (status === 403 && envelope.msg === 'mesh_capability_denied') {
            throw new AdmissionError(403, 'mesh_capability_denied');
          }
          if (status === 403 && envelope.code === 40301) {
            throw new SyncPathForbiddenError(envelope.msg ?? 'Peer file export forbidden');
          }
          throw new Error(envelope.msg ?? `Peer file export failed (HTTP ${status})`);
        }
        return envelope.data;
      },
      importPeerFiles: async (peerId, input) => {
        const { status, envelope } = await forwardPeerJson<import('@kiki/protocol').SyncFilesTransferReceipt>(
          peerId,
          'syncFilesImport',
          input,
        );
        if (status >= 400 || envelope.code !== 0 || envelope.data === undefined) {
          if (status === 403 && envelope.msg === 'mesh_capability_denied') {
            throw new AdmissionError(403, 'mesh_capability_denied');
          }
          if (status === 403 && envelope.code === 40301) {
            throw new SyncPathForbiddenError(envelope.msg ?? 'Peer file import forbidden');
          }
          throw new Error(envelope.msg ?? `Peer file import failed (HTTP ${status})`);
        }
        return envelope.data;
      },
      pullSessionsStream: async (peerId, sessions) => {
        const record = resolveOutboundConnection(peerId);
        if (record === undefined) {
          throw new MeshPeerUnavailableError(404, 'peer_not_found', peerId, `Peer '${peerId}' not found`);
        }
        const lease = remoteConnections.lease(record.id);
        let handedOff = false;
        try {
          const response = await remoteConnections.forward(
            record.id,
            { operation: 'syncSessionsExportStream', body: { sessions } },
            lease.signal,
          );
          if (response.status >= 400 || response.body === null) {
            const parsed = (await readBoundedJsonBody(response, 65_536, lease.signal).catch(() => ({}))) as { readonly msg?: string };
            const err = new Error(parsed.msg ?? `Peer session stream export failed (HTTP ${response.status})`) as Error & { status?: number };
            err.status = response.status;
            throw err;
          }
          const nodeStream = Readable.fromWeb(response.body as unknown as import('node:stream/web').ReadableStream);
          handedOff = true;
          const release = () => { lease.release(); };
          nodeStream.once('end', release);
          nodeStream.once('close', release);
          nodeStream.once('error', release);
          return nodeStream;
        } finally {
          if (!handedOff) lease.release();
        }
      },
      pushSessionsStream: async (peerId, stream, options) => {
        const record = resolveOutboundConnection(peerId);
        if (record === undefined) {
          throw new MeshPeerUnavailableError(404, 'peer_not_found', peerId, `Peer '${peerId}' not found`);
        }
        const lease = remoteConnections.lease(record.id);
        try {
          const query: Record<string, string> = {};
          if (options?.targetWorkDir !== undefined) query['target_work_dir'] = options.targetWorkDir;
          if (options?.targetProjectId !== undefined) query['target_project_id'] = options.targetProjectId;
          const response = await remoteConnections.forward(
            record.id,
            { operation: 'syncSessionsImportStream', query },
            lease.signal,
            Readable.toWeb(stream) as unknown as Parameters<typeof remoteConnections.forward>[3],
            'application/gzip',
          );
          const parsed = (await readBoundedJsonBody(response, 65_536, lease.signal).catch(() => ({}))) as {
            readonly code?: number;
            readonly msg?: string;
            readonly data?: { readonly sessionsApplied: number; readonly sessionsSkipped: number };
          };
          if (response.status >= 400 || parsed.code !== 0 || parsed.data === undefined) {
            const err = new Error(parsed.msg ?? `Peer session stream import failed (HTTP ${response.status})`) as Error & { status?: number };
            err.status = response.status;
            throw err;
          }
          return parsed.data;
        } finally {
          lease.release();
        }
      },
    },
  });
  await preparing(syncService.ensureDeviceKeypair().catch(() => undefined));
  const resolveMeshPeer = (targetId: string): MeshPeerDescriptor | undefined => {
    const outbound = resolveOutboundConnection(targetId);
    if (outbound !== undefined) {
      return {
        id: outbound.id,
        label: outbound.label,
        endpoint: outbound.endpoint,
        online: outbound.enabled && outbound.state === 'online',
        trustTier: outbound.trustTier,
        meshCapabilities: outbound.meshCapabilities,
      };
    }
    const inbound = admission
      .status()
      .grants.find(
        (grant) =>
          grant.status === 'approved' &&
          (grant.id === targetId ||
            grant.source.hostId === targetId ||
            grant.source.homeId === targetId ||
            grant.label === targetId),
      );
    if (inbound !== undefined) {
      return {
        id: inbound.id,
        label: inbound.label,
        online: true,
        trustTier: inbound.trustTier,
        meshCapabilities: inbound.meshCapabilities,
      };
    }
    return undefined;
  };
  let meshServiceRef!: MeshService;
  const meshService = new MeshService({
    homeDir,
    hostId: connectionIdentity.hostId,
    storage: core.accessor.get(IFileSystemStorageService),
    leaseStore: core.accessor.get(IMeshLeaseStore),
    resolvePeer: resolveMeshPeer,
    dialRemote: createPeerTcpDialer(resolveMeshPeer),
    onInboundExecute: createInboundMeshExecutor({
      core,
      homeDir,
      getMeshService: () => meshServiceRef,
    }),
    executeRemoteAction: async (peer, input) => {
      const { status, envelope } = await forwardPeerJson<Record<string, unknown>>(
        peer.id,
        'meshInboundExecute',
        {
          operation: input.operation,
          action: input.action,
          targetId: 'local',
          sessionId: input.sessionId,
          overrideHumanLease: input.overrideHumanLease,
          expectedEpoch: input.expectedEpoch,
          payload: input.payload,
        },
      );
      if (status === 409 && envelope.msg === 'human_controlling' && envelope.data !== undefined) {
        const data = envelope.data as { targetId?: string; expiresAt?: number; epoch?: number };
        throw new HumanControllingError({
          targetId: data.targetId ?? peer.id,
          expiresAt: data.expiresAt ?? Date.now() + 60_000,
          epoch: data.epoch ?? 0,
        });
      }
      if (status === 409 && envelope.msg === 'stale_epoch' && envelope.data !== undefined) {
        const data = envelope.data as { targetId?: string; expectedEpoch?: number; currentEpoch?: number };
        throw new StaleEpochError(
          data.targetId ?? peer.id,
          data.expectedEpoch ?? input.expectedEpoch ?? 0,
          data.currentEpoch ?? 0,
        );
      }
      if (status === 403 && envelope.msg === 'mesh_capability_denied') {
        const data = envelope.data as { requiredCapability?: unknown } | undefined;
        const required = typeof data?.requiredCapability === 'string'
          ? (data.requiredCapability as ReturnType<typeof requiredCapabilityForOperation>)
          : requiredCapabilityForOperation(input.operation);
        throw new MeshCapabilityDeniedError(peer.id, peer.trustTier ?? 'restricted_peer', required);
      }
      if (status === 403) {
        throw new MeshApprovalRejectedError(envelope.msg ?? 'Remote mesh execution rejected');
      }
      if (status >= 400 || envelope.code !== 0) {
        throw new Error(envelope.msg ?? `Remote mesh execution failed (HTTP ${status})`);
      }
      return envelope.data;
    },
    onStateBatch: (transitions) => {
      logger.debug({ count: transitions.length }, 'mesh state transition batch');
    },
    resolveSessionContext: (sessionId) => {
      const live = getLiveSessionById(core.accessor, sessionId);
      if (live === undefined) return undefined;
      const approvalService = live.accessor.get(ISessionApprovalService);
      const mainAgent = live.accessor.get(IAgentLifecycleService).get(MAIN_AGENT_ID);
      const permissionMode = mainAgent?.accessor.get(IAgentPermissionModeService).mode ?? 'auto';
      return { permissionMode, approvalService };
    },
    resolveTargetPermissionMode: () => {
      const configured = core.accessor.get(IConfigService).get<string>('defaultPermissionMode');
      return configured === 'manual' || configured === 'review' || configured === 'auto' || configured === 'yolo'
        ? configured
        : 'auto';
    },
  });
  meshServiceRef = meshService;
  registerMeshRoutes(app, meshService);
  registerSyncRoutes(app, syncService);
  let portableSpacesRevision = 0;
  const portableSpaces = new PortableSpaceService(new SpaceEndpoints({
    bootstrap: bootstrapInfo,
    config: core.accessor.get(IConfigService),
    registry: core.accessor.get(IConfigRegistry),
    mcp: core.accessor.get(IMcpConfigStore),
    memory: core.accessor.get(IMemoryStore),
    memoryPersistence: core.accessor.get(IMemoryPersistence),
    scopes: core.accessor.get(IMemoryScopes),
    plugins: pluginService,
    sessions: core.accessor.get(ISessionManager),
    index: core.accessor.get(ISessionIndex),
    logs: core.accessor.get(IAppendLogStore),
    storage: core.accessor.get(IFileSystemStorageService),
    onSessionsMutated: (sessionIds) => {
      for (const sessionId of sessionIds) broadcaster.invalidateWatermark(sessionId, 'import');
    },
    log: core.accessor.get(ILogService),
  }, syncService, opts.allowLoopbackSubscriptions ? { allowLoopback: true } : undefined), {
    documents: core.accessor.get(IAtomicDocumentStore),
    onChanged: (change) => broadcaster.publishPortableSpacesChanged({
      spaceId: change.spaceId,
      revision: ++portableSpacesRevision,
      at: Date.now(),
      reason: change.reason,
    }),
  });
  registerPortableSpaceRoutes(app, portableSpaces, localOwnerToken);
  const personalSyncConfig = core.accessor.get(IConfigService);
  const personalSyncBootstrap = core.accessor.get(IBootstrapService);
  const personalSyncEngine = new PersonalSyncEngine({
    homeDir: resolveKikiHome(opts.homeDir),
    spaceId: personalSyncBootstrap.spaceId ?? 'main',
    baseHomeDir: personalSyncBootstrap.baseHomeDir,
    memory: core.accessor.get(IMemoryStore),
    memoryScopes: core.accessor.get(IMemoryScopes),
    watchService: core.accessor.get(IHostFsWatchService),
    configRegistry: core.accessor.get(IConfigRegistry),
    reloadLive: async () => {
      const before = new Set(personalSyncConfig.diagnostics().map((d) => `${d.severity}:${d.domain ?? ''}:${d.message}`));
      await personalSyncConfig.reload();
      const freshProblems = personalSyncConfig.diagnostics().filter((d) => {
        const key = `${d.severity}:${d.domain ?? ''}:${d.message}`;
        if (before.has(key)) return false;
        return d.severity === 'error' || d.message.startsWith('Ignored invalid config section');
      });
      if (freshProblems.length > 0) {
        throw new Error(freshProblems.map((d) => d.message).join('; '));
      }
    },
    log: { warn: (message) => logger.warn(message), error: (message) => logger.error(message), info: (message) => logger.info(message) },
  });
  registerPersonalSyncRoutes(app, personalSyncEngine, localOwnerToken);
  void personalSyncEngine.start().catch((error) => {
    logger.warn(`personal sync start failed: ${error instanceof Error ? error.message : String(error)}`);
  });
  app.addHook('preClose', async () => {
    await personalSyncEngine.stop();
  });
  portableSpaces.startAutoSync();
  app.addHook('preClose', async () => {
    await portableSpaces.dispose();
    await core.accessor.get(IErrorTelemetryService).shutdown();
    await meshService.close();
  });
  const pairingHooks: { current?: PairingHooks } = {};
  const connectionEvents = core.accessor.get(IEventService);
  let connectionsRevision = 0;
  const publishConnectionsChanged = (
    reason?: 'created' | 'updated' | 'deleted' | 'paired' | 'state_changed',
    connectionId?: string,
  ) => connectionEvents.publish(new RemoteConnectionsChanged({
    payload: {
      revision: ++connectionsRevision,
      at: Date.now(),
      ...(reason === undefined ? {} : { reason }),
      ...(connectionId === undefined ? {} : { connection_id: connectionId }),
    },
  }));
  const relayTunnel = new RelayTunnelService({
    configService: core.accessor.get(IConfigService),
    identity: peerTls,
    isInboundEnabled: () => admission.status().enabled,
    ensurePeerLoopback: async () => {
      await peerListeners?.ensure();
      return peerListeners?.loopbackUrl();
    },
    getLoopbackUrl: () => peerListeners?.loopbackUrl(),
    onDidChange: () => publishConnectionsChanged('updated'),
    onDidPolicyChange: (policy) => remoteConnections.applyRelayPolicyChange(policy),
  });
  const p2pSupervisor = new P2pHelperSupervisor({ env: opts.env, logger });
  const p2pCoordinator = new P2pCoordinator({
    supervisor: p2pSupervisor,
    ensurePeerLoopback: async () => {
      await peerListeners?.ensure();
      return peerListeners?.loopbackUrl();
    },
    getLoopbackUrl: () => peerListeners?.loopbackUrl(),
    getStunUrls: () => relayTunnel.stunUrls(),
    logger,
  });
  remoteConnections.setP2pUpgradeContext({
    coordinator: p2pCoordinator,
    getPolicy: () => relayTunnel.policy(),
    getStunUrls: () => relayTunnel.stunUrls(),
  });
  app.addHook('preClose', async () => {
    await p2pCoordinator.close();
    await p2pSupervisor.close();
    await relayTunnel.close();
  });
  const wssBroker = registerRemoteConnectionRoutes(app, admission, remoteConnections, registration.serverId, () => authTokenService.getToken(), sshRemote, pairingHooks, web, () => (peerListeners?.urls().length || peerListeners?.loopbackUrl() !== undefined) ? peerTls?.tlsFingerprint : undefined, mintPanelDocument, () => syncService.peekDeviceRecipient(), peerRequests, relayTunnel, p2pCoordinator);
  threadBridge = await registerSpaceThreadBridge(app, core, admission, remoteConnections, transcriptService, shutdownController.signal, peerBridgeRegistry);
  const pairedBridge = threadBridge;
  remoteConnections.setPeerBridgeRegistry(peerBridgeRegistry);
  const remappedIds = await remoteConnections.reconcileDuplicates((grantId) => admission.approvedPeer(grantId) === undefined);
  if (remappedIds.size > 0) {
    await pairedBridge.remapConnectionIds(remappedIds);
  }
  const connectionChangeSubscriptions = [
    remoteConnections.onDidChange((change) => publishConnectionsChanged(change.reason, change.connection_id)),
    admission.onDidPersistChange((change) => publishConnectionsChanged(change.reason, change.grantId)),
    pairedBridge.onDidChange(() => publishConnectionsChanged('updated')),
    peerBridgeRegistry.onDidAttach((grantId, advertisement) => remoteConnections.noteReversePeerAttached(grantId, advertisement)),
    peerBridgeRegistry.onDidDetach((grantId) => remoteConnections.noteReversePeerDetached(grantId)),
  ];
  app.addHook('preClose', () => { for (const subscription of connectionChangeSubscriptions) subscription.dispose(); });
  remoteConnections.setPairingBridgeRetirement((id, grantId) => pairedBridge.retirePairing(id, grantId));
  pairingHooks.current = {
    workspaces: async () => [...await core.accessor.get(IWorkspaceService).list()].toSorted((left, right) => right.lastOpenedAt - left.lastOpenedAt).map((workspace) => workspace.id),
    issueBridges: (input) => pairedBridge.issuePairingBridges(input),
    installBridge: async (connectionId, grant, credential, connectionGrantId, borrowTools) => { await pairedBridge.install({ connectionId, grant, credential }, connectionGrantId, borrowTools); },
    revokeBridge: (id, source) => pairedBridge.revokeInboundFrom(id, source),
    revokedBridges: (source) => pairedBridge.revokedPairingBridges(source),
    retireBridges: (id, ids) => pairedBridge.retireConfirmedBridges(id, ids),
    enableThreads: () => pairedBridge.enableThreads(),
    x25519Recipient: () => syncService.peekDeviceRecipient(),
    loopbackEndpoint: () => peerListeners?.loopbackUrl(),
    relayPairingEndpoints: (expiresAtMs) => relayTunnel.mintPairingEndpoints(expiresAtMs),
    relayGrantEndpoints: (grantId) => relayTunnel.mintGrantEndpoints(grantId),
    endpoints: async () => {
      const urls = [...await (peerListeners?.ensure() ?? Promise.resolve([]))];
      const status = web.status();
      if (urls.length === 0 && status.enabled && status.url !== null) urls.push(status.url);
      return urls;
    },
  };
  registerUsageExportRoutes(app, usageExport.service);
  registerProviderQuotaRoutes(app, providerQuota);
  app.addHook('preClose', async () => { providerQuota.close(); });
  const spaceSummary = new SpaceSummaryProjection(core);
  app.get('/api/space-summary', async (request, reply) => {
    const base = spaceSummary.read();
    const extras = pairingHooks.current === undefined ? [] : await pairingHooks.current.endpoints().catch(() => []);
    const advertisedDirect = directEndpoints({ host: request.socket.localAddress ?? '127.0.0.1', port: request.socket.localPort ?? 0 }, extras);
    const callerPeer = peerAudience(request);
    const advertisedRelay = callerPeer?.grantId === undefined ? undefined : pairingHooks.current?.relayGrantEndpoints?.(callerPeer.grantId);
    return reply.send({
      code: 0,
      msg: 'OK',
      data: {
        ...base,
        bootEpoch: registration.serverId,
        ...(advertisedDirect.length > 0 ? { directEndpoints: advertisedDirect } : {}),
        ...(advertisedRelay !== undefined && advertisedRelay.length > 0 ? { relayEndpoints: [...advertisedRelay] } : {}),
      },
    });
  });
  app.addHook('onClose', async () => { spaceSummary.dispose(); await spaceSummary.disposeAsync(); });
  const scopedSockets = new WeakMap<IncomingMessage, SessionAccessToken>();
  const wssV1 = registerWsV1(core, {
    sessionAccess: (request) => scopedSockets.get(request),
    validateCredential: (token) => audience.authorizeSocket(token, { url: WS_PATH_V1, headers: {} } as IncomingMessage).then(() => true, () => false),
    registry: connectionRegistry,
    broadcaster,
    fsWatchBridge,
    enableTerminals,
    logger,
    env: opts.env,
  });
  const panelStreams = createPluginPanelStreamServer(core);
  const wssPanelStreams = panelStreams.server;
  const localHomeBroker = createLocalHomeBrokerWsServer(core);
  const wssLocalHomes = localHomeBroker.server;
  app.addHook('preClose', () => {
    for (const ws of wssPanelStreams.clients) ws.terminate();
    wssPanelStreams.close();
    for (const ws of wssLocalHomes.clients) ws.terminate();
    wssLocalHomes.close();
  });
  const wsAuthGeneration = new WeakMap<object, number>();
  if (managedTokenStore !== undefined) {
    let authGeneration = managedTokenStore.generation();
    authMonitor = setInterval(() => {
      const next = managedTokenStore.generation();
      if (next === authGeneration) return;
      authGeneration = next;
      admission.closeAll();
      for (const socket of [...wssV1.clients, ...wssKlient.clients, ...wssKlient.peerServer.clients, ...wssBroker.clients, ...wssPanelStreams.clients, ...wssLocalHomes.clients]) {
        if (wsAuthGeneration.get(socket) === next) continue;
        if (wssPanelStreams.clients.has(socket)) panelStreams.closeStream(socket, 4001, 'server authentication changed');
        else socket.close(4001, 'server authentication changed');
      }
    }, 250);
    authMonitor.unref();
  }

  const handleUpgrade = async (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> => {
    const url = req.url ?? '';
    const isV1 = url === WS_PATH_V1 || url.startsWith(`${WS_PATH_V1}?`);
    const isKlient = url === KLIENT_EVENTS_PATH || url.startsWith(`${KLIENT_EVENTS_PATH}?`);
    const isBroker = CONNECTION_BROKER_WS.test(url);
    const isLocalHomeBroker = LOCAL_HOME_BROKER_WS.test(url);
    const isPanelStream = PLUGIN_PANEL_STREAM_PATH.test(url);
    const header = req.headers.authorization;
    const protocolToken = extractWsBearerToken(req.headers['sec-websocket-protocol']);
    const hasBearerProtocol = req.headers['sec-websocket-protocol']?.split(',').some((entry) => entry.trim().startsWith('kimi-code.bearer.')) === true;
    const candidate = header === undefined ? hasBearerProtocol ? protocolToken ?? '' : null : header.startsWith('Bearer ') ? header.slice(7) : '';
    let scoped: SessionAccessToken | undefined;
    if (candidate?.startsWith('ksa_')) {
      await sessionAccess.ready;
      scoped = sessionAccess.lookup(candidate);
      const invalid = scoped === undefined || !sessionAccess.config().enabled || !isSessionAccessLoopback(req, webRequests, peerRequests);
      if (invalid || !isV1 || req.method !== 'GET' || scoped!.session_id === undefined || !scoped!.scopes.includes('read')) {
        const body = JSON.stringify({ code: 40101, msg: invalid ? 'Unauthorized' : 'session_access_scope' });
        socket.end(`HTTP/1.1 ${invalid ? '401 Unauthorized' : '403 Forbidden'}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
        return;
      }
    } else if (!isV1 && !isKlient && !isBroker && !isLocalHomeBroker && !isPanelStream) {
      socket.destroy();
      return;
    }

    if ((webRequests.has(req) && (!web.status().enabled || !web.hostAllowed(req.headers.host))) || (!web.hostAllowed(req.headers.host) && !hostCheck.isAllowed(req.headers.host))) {
      logger.warn(
        { remoteAddress: req.socket.remoteAddress, path: url, reason: 'host_not_allowed' },
        'ws upgrade rejected',
      );
      (socket as Socket).write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      (socket as Socket).destroy();
      return;
    }
    if (!isOriginAllowed(req.headers.origin, req.headers.host, allowedOrigins)) {
      logger.warn(
        { remoteAddress: req.socket.remoteAddress, path: url, reason: 'origin_not_allowed' },
        'ws upgrade rejected',
      );
      (socket as Socket).write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      (socket as Socket).destroy();
      return;
    }

    const admittedGeneration = managedTokenStore?.generation();
    let admitted: Awaited<ReturnType<ConnectionAudience['authorizeSocket']>> = 'local';
    let browser: WebPrincipal | undefined;
    if (scoped === undefined && (opts.disableAuth !== true || isBroker || isLocalHomeBroker || peerGrant(req.headers) !== undefined || peerRequests.has(req))) {
      try {
        if (header === undefined && !hasBearerProtocol) {
          if (peerRequests.has(req)) throw new AdmissionError(401, 'connection_not_approved');
          if (isLocalHomeBroker) {
            if (webRequests.has(req) || typeof req.headers.cookie === 'string') {
              throw new AdmissionError(403, 'local_owner_required');
            }
            throw new AdmissionError(401, 'invalid_owner_credential');
          }
          web.requireOrigin(req); browser = web.authenticate(req); setWebPrincipal(req, browser);
          if (isBroker) {
            const brokerId = CONNECTION_BROKER_WS.exec(url)?.[1];
            let record: ReturnType<typeof remoteConnections.get> | undefined;
            try { record = brokerId === undefined ? undefined : remoteConnections.get(brokerId); } catch { record = undefined; }
            if (brokerId === undefined || !web.isConnectionShared(brokerId) || record === undefined || !record.enabled || ['disabled', 'authentication_required', 'identity_changed'].includes(record.state) || !record.purposes.includes('gui')) {
              throw new AdmissionError(403, 'connection_not_shared');
            }
          }
        } else if (isLocalHomeBroker) {
          if (webRequests.has(req) || peerRequests.has(req)) throw new AdmissionError(403, 'local_owner_required');
          if (candidate === null || !matchesLocalOwner(candidate, localOwnerToken)) {
            if (candidate !== null && (admission.matchBearer(candidate) !== undefined || await validateCredential(candidate))) {
              throw new AdmissionError(403, 'local_owner_required');
            }
            throw new AdmissionError(401, 'invalid_owner_credential');
          }
          admitted = 'local';
        } else admitted = await audience.authorizeSocket(candidate, req);
        if (isBroker && admitted !== 'local') throw new AdmissionError(403, 'local_owner_required');
        if (peerRequests.has(req) && admitted === 'local' && (isKlient || isV1)) throw new AdmissionError(403, 'connection_not_approved');
        if (admittedGeneration !== undefined && admittedGeneration !== managedTokenStore?.generation()) throw new AdmissionError(401, 'authentication_changed');
      } catch (error) {
        const status = error instanceof AdmissionError ? error.status : 401;
        const phrase = status === 403 ? 'Forbidden' : 'Unauthorized';
        (socket as Socket).write(`HTTP/1.1 ${status} ${phrase}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
        return;
      }
    }
    if (isLocalHomeBroker) {
      try {
        await localHomeBroker.prepareUpgrade(req);
      } catch (error) {
        if (error instanceof LocalHomeColdError) {
          const body = JSON.stringify({ code: error.code, msg: error.reason, data: null });
          socket.end(`HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
          return;
        }
        const status = error instanceof AdmissionError ? error.status : 500;
        const reason = error instanceof AdmissionError ? error.reason : 'local_home_upgrade_failed';
        const code = status === 403 ? 40301 : status === 404 ? 40401 : status === 409 ? 40901 : 40001;
        const body = JSON.stringify({ code, msg: reason, data: null });
        socket.end(`HTTP/1.1 ${status} Error\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
        return;
      }
    }
    (socket as Socket).setNoDelay(true);
    const wss = isPanelStream ? wssPanelStreams : isLocalHomeBroker ? wssLocalHomes : isBroker ? wssBroker : isV1 ? wssV1 : admitted === 'local' ? wssKlient : wssKlient.peerServer;
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (admittedGeneration !== undefined) {
        wsAuthGeneration.set(ws, admittedGeneration);
        if (admittedGeneration !== managedTokenStore?.generation()) { ws.close(4001, 'server authentication changed'); return; }
      }
      if (browser !== undefined) {
        const detach = web.attach(browser, () => ws.terminate()); ws.once('close', detach);
        if (ws.readyState !== 1) return;
      }
      if (admitted !== 'local') {
        const controller = new AbortController();
        admitted.signal = controller.signal;
        const detach = admission.attach(admitted.grantId, () => { controller.abort(); ws.terminate(); });
        ws.once('close', detach);
        try {
          const authorized = admission.authorize(peerGrant(req.headers) ?? candidate ?? undefined);
          if (authorized.id !== admitted.grantId || authorized.revision !== admitted.revision) throw new AdmissionError(401, 'connection_not_approved');
        } catch { ws.close(4001, 'connection revoked'); return; }
      }
      if (scoped !== undefined) {
        scopedSockets.set(req, scoped);
        ws.once('close', sessionAccess.attach(scoped, () => ws.close(4001, 'session access revoked')));
      }
      wss.emit('connection', ws, req);
    });
  };
  app.server.on('upgrade', (req, socket, head) => {
    void handleUpgrade(req, socket, head).catch(() =>
      logger.error({ event_type: 'ws_upgrade_failed' }, 'ws upgrade handler failed'),
    );
  });

  app.addHook('onClose', async () => {
    connectionRegistry.closeAll('server shutting down');
    const forceTerminateTimer = setTimeout(() => {
      for (const socket of wssV1.clients) {
        try {
          socket.terminate();
        } catch {
          continue;
        }
      }
    }, 250);
    forceTerminateTimer.unref();
    try {
      await new Promise<void>((resolve) => wssV1.close(() => resolve()));
    } finally {
      clearTimeout(forceTerminateTimer);
    }
  });

  app.get('/asyncapi.json', async (_req, reply) => {
    return reply
      .type('application/json')
      .send(
        createAsyncApiDocument({
          version: serverVersion,
          serverHost: host,
          enableTerminals,
        }),
      );
  });

  app.get('/openapi.json', async (_req, reply) => {
    const openApiDocument = (app as unknown as { swagger(): unknown }).swagger();
    return reply.type('application/json').send(openApiDocument);
  });

  if (opts.webAssetsDir !== undefined) {
    await registerWebAssetRoutes(app, opts.webAssetsDir);
  }

  startupPhases['routes_and_services_ms'] = Math.round(performance.now() - routesStarted);
  await preparing(pluginReady);
  const listenStarted = performance.now();
  try {
    if (continuation === undefined) {
      await listenWithPortRetry({ listen: (h, p) => app.listen({ host: h, port: p }), host, port, logger });
    } else {
      continuation.signal.throwIfAborted();
      await continuation.releaseListener();
      continuation.signal.throwIfAborted();
      await app.listen({ host, port });
      continuation.signal.throwIfAborted();
    }
  } catch (error) {
    if (startup === undefined) {
      try { await close(); } catch {}
    }
    throw error;
  }
  startupPhases['listen_ms'] = Math.round(performance.now() - listenStarted);

  const address = app.server.address();
  const boundPort = typeof address === 'object' && address !== null ? address.port : port;
  unmanagedSwitchOwner?.update({ port: boundPort });
  if (peerTls !== undefined) {
    const preferredPeerPort = resolvePreferredPeerPort(port, boundPort, opts.env);
    peerListeners = new PeerListeners(app, preferredPeerPort, peerRequests, true, peerTls, opts.env?.['KIKI_DISABLE_LAN_PEER_LISTENERS'] === '1');
  }
  peerAdmissionHook = admission.onDidChange(function reconcilePeerListeners(change) {
    if (change.kind === 'revoked' && change.grantId !== undefined) {
      p2pCoordinator.revokeGrant(change.grantId);
    }
    if (change.enabled) void peerListeners?.ensure().catch(() => undefined);
    void relayTunnel.reconcileNow().catch(() => undefined);
  });

  const postListenStarted = performance.now();
  await preparing(registration.update({ port: boundPort }));
  try {
    await preparing(web.ready());
    if (admission.status().enabled && peerListeners !== undefined) await preparing(peerListeners.ensure());
    await preparing(relayTunnel.start());
    continuation?.signal.throwIfAborted();
  }
  catch (error) { if (startup === undefined) await close(); throw error; }
  startupPhases['post_listen_ms'] = Math.round(performance.now() - postListenStarted);
  remoteConnections.start();
  if (threadBridge !== undefined) {
    outboundPeerBridge = new OutboundPeerBridgeClient(remoteConnections, threadBridge, shutdownController.signal, undefined, {
      env: opts.env,
      localAdvertisement: async () => {
        const urls = pairingHooks.current === undefined ? [] : await pairingHooks.current.endpoints().catch(() => []);
        const ranked = directEndpoints({ host: '127.0.0.1', port: boundPort }, urls);
        return {
          ...(ranked.length > 0 ? { directEndpoints: ranked } : {}),
          bootEpoch: registration.serverId,
        };
      },
      localGuiForward: async (req) => {
        let pathname = req.path.split(/[?#]/, 1)[0] ?? '';
        try { pathname = decodeURIComponent(pathname); } catch {
          return { status: 403, envelope: { code: 40101, msg: 'local_owner_required', data: null } };
        }
        if (/^\/api\/(?:debug|desktop|klient\/delegation|shutdown|web-access|usage-export)(?:\/|$)/.test(pathname) || pathname === '/mcp') {
          return { status: 403, envelope: { code: 40101, msg: 'local_owner_required', data: null } };
        }
        const bearerPeer = admission.matchBearer(req.grant);
        if (bearerPeer === undefined) {
          admission.authorize(req.grant);
          if (req.ownerToken === localOwnerToken) {
            return { status: 403, envelope: { code: 40101, msg: 'local_owner_required', data: null } };
          }
        }
        const injected = await app.inject({
          method: req.method,
          url: req.path,
          headers: {
            authorization: `Bearer ${bearerPeer !== undefined ? req.grant : req.ownerToken}`,
            'x-kiki-connection-grant': req.grant,
            ...(req.body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(req.body === undefined ? {} : { payload: JSON.stringify(req.body) }),
        });
        let envelope: Record<string, unknown>;
        try {
          const parsed = JSON.parse(injected.body) as unknown;
          envelope = parsed !== null && typeof parsed === 'object'
            ? parsed as Record<string, unknown>
            : { code: injected.statusCode >= 200 && injected.statusCode < 300 ? 0 : 50001, msg: 'OK', data: parsed };
        } catch {
          envelope = { code: 50201, msg: 'invalid_gui_forward_response', data: null };
        }
        return { status: injected.statusCode, envelope };
      },
    });
    outboundPeerBridge.start();
  }
  firstView.listen();
  logger.info(
    {
      event_type: 'server_startup_phases',
      total_ms: Math.round(performance.now() - startupT0),
      phases: startupPhases,
    },
    'server startup phases',
  );
  void firstView.after.then(async () => {
    if (shutdownController.signal.aborted) return;
    usageExport.start();
    try {
      core.accessor.get(IGlobalSearchService).setLiveTranscriptSource(transcriptService, navigation());
    } catch (error) {
      logger.warn({ error }, 'global search startup failed; server remains available');
    }
    try { opts.onFirstViewReady?.(); }
    catch (error) { logger.warn({ error }, 'host warmup failed'); }
    await runPostListenWarmup();
  }).catch((error: unknown) => {
    if (shutdownController.signal.aborted) return;
    logger.warn(
      { err: error instanceof Error ? error.message : String(error) },
      'post-listen warmup failed; server remains available',
    );
  });

  if (opts.idleExitMs !== undefined) {
    const idleExitMs = opts.idleExitMs;
    let idleSince = Date.now();
    const intervalMs = Math.min(1_000, Math.max(10, Math.floor(idleExitMs / 4)));
    idleTimer = setInterval(() => {
      const busy = core.accessor
        .get(ISessionManager)
        .list()
        .some((session) => idleExitBlocked(
          session.accessor.get(ISessionActivityView).state(),
          session.accessor.get(ISessionInteractionService).listPending('user_tool').length,
        ));
      if (web.status().enabled || leaseRegistry.activeCount() > 0 || admission.interactiveActiveCount() > 0 || remoteConnections.interactiveActiveCount() > 0 || wssKlient.activeLocalCount() > 0 || busy) {
        idleSince = Date.now();
        return;
      }
      if (Date.now() - idleSince >= idleExitMs) {
        closeReason = 'idle';
        void close().catch(() => logger.error({ event_type: 'idle_server_close_failed' }, 'idle server close failed'));
      }
    }, intervalMs);
    idleTimer.unref();
  }

  const subscribeTurnSummary = (listener: (summary: ServerTurnSummary) => void): (() => void) => {
    const manager = core.accessor.get(ISessionManager);
    const sessionWatchers = new Map<string, { dispose(): void | Promise<void> }>();
    const sessionFlags = new Map<string, { busy: boolean; executing: boolean; pendingInteraction: boolean }>();
    let activeCount = 0;
    let executingCount = 0;
    let pendingInteractionCount = 0;
    let lastKey = '';
    const emit = (): void => {
      if (shutdownController.signal.aborted) return;
      const executing = executingCount > 0;
      const pendingInteraction = pendingInteractionCount > 0;
      const key = `${activeCount}:${Number(executing)}:${Number(pendingInteraction)}`;
      if (key === lastKey) return;
      lastKey = key;
      listener({ active: activeCount, executing, pendingInteraction });
    };
    const syncSession = (session: { readonly id: string; readonly accessor: Scope['accessor'] }): void => {
      const state = session.accessor.get(ISessionActivityView).state();
      const next = {
        busy: state.busy,
        executing: state.executing === true,
        pendingInteraction: state.pendingInteraction !== 'none',
      };
      const prev = sessionFlags.get(session.id);
      if (prev !== undefined) {
        if (prev.busy) activeCount -= 1;
        if (prev.executing) executingCount -= 1;
        if (prev.pendingInteraction) pendingInteractionCount -= 1;
      }
      if (next.busy) activeCount += 1;
      if (next.executing) executingCount += 1;
      if (next.pendingInteraction) pendingInteractionCount += 1;
      sessionFlags.set(session.id, next);
    };
    const watch = (session: { readonly id: string; readonly accessor: Scope['accessor'] }): void => {
      void sessionWatchers.get(session.id)?.dispose();
      syncSession(session);
      sessionWatchers.set(session.id, session.accessor.get(ISessionActivityView).onDidChange(() => {
        syncSession(session);
        emit();
      }));
    };
    const unwatch = (sessionId: string): void => {
      void sessionWatchers.get(sessionId)?.dispose();
      sessionWatchers.delete(sessionId);
      const prev = sessionFlags.get(sessionId);
      if (prev !== undefined) {
        if (prev.busy) activeCount -= 1;
        if (prev.executing) executingCount -= 1;
        if (prev.pendingInteraction) pendingInteractionCount -= 1;
        sessionFlags.delete(sessionId);
      }
    };
    for (const session of manager.list()) watch(session);
    const created = manager.onDidCreateSession?.(({ sessionId }) => {
      const session = manager.get(sessionId);
      if (session !== undefined) watch(session);
      emit();
    });
    const closedSub = manager.onDidCloseSession?.(({ sessionId }) => { unwatch(sessionId); emit(); });
    const archivedSub = manager.onDidArchiveSession?.(({ sessionId }) => { unwatch(sessionId); emit(); });
    emit();
    return () => {
      for (const watcher of sessionWatchers.values()) void watcher.dispose();
      sessionWatchers.clear();
      sessionFlags.clear();
      void created?.dispose();
      void closedSub?.dispose();
      void archivedSub?.dispose();
    };
  };

  const cancelActiveTurns = (): number => {
    let cancelled = 0;
    for (const session of core.accessor.get(ISessionManager).list()) {
      for (const agent of session.accessor.get(IAgentLifecycleService).list()) {
        const loop = agent.accessor.get(IAgentLoopService);
        if (loop.status().state === 'running') {
          loop.cancelFromUser();
          cancelled += 1;
        }
      }
    }
    return cancelled;
  };

  startupComplete = true;
  return {
    app,
    core,
    broadcaster,
    connectionRegistry,
    authTokenService,
    localOwnerToken,
    admission,
    remoteConnections,
    serverId: registration.serverId,
    host,
    port: boundPort,
    closed,
    exitReceipt,
    notifyNetworkChange: (state) => {
      outboundPeerBridge?.notifyNetworkChange(state);
      if (state === 'available') remoteConnections.notifyNetworkOrWakeChange();
    },
    subscribeTurnSummary,
    cancelActiveTurns,
    close,
  };
}

export function idleExitBlocked(activity: { readonly busy: boolean; readonly pendingInteraction: string }, pendingUserTools: number): boolean {
  return activity.busy || activity.pendingInteraction !== 'none' || pendingUserTools > 0;
}

export interface ImInteractionSyncSchedulerOptions {
  readonly sync: () => Promise<void>;
  readonly isPromptActive: () => boolean | Promise<boolean>;
  readonly baseIntervalMs: number;
  readonly maxIntervalMs: number;
  readonly onError?: (error: unknown) => void;
}

export function resolveImInteractionSyncIntervals(
  env: Readonly<Record<string, string | undefined>> = process.env,
): { readonly baseIntervalMs: number; readonly maxIntervalMs: number } {
  const baseIntervalMs = runtimeEnvMs(env['KIKI_IM_INTERACTION_SYNC_INTERVAL_MS'], 2_000);
  const configuredMax = runtimeEnvMs(env['KIKI_IM_INTERACTION_SYNC_MAX_INTERVAL_MS'], 30_000);
  return { baseIntervalMs, maxIntervalMs: Math.max(baseIntervalMs, configuredMax) };
}

function runtimeEnvMs(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (trimmed === '') return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.floor(parsed);
}

export class ImInteractionSyncScheduler {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private dirty = false;
  private stopped = false;
  private idlePasses = 0;
  private resetAfterPass = false;
  private readonly baseIntervalMs: number;
  private readonly maxIntervalMs: number;
  private readonly sync: () => Promise<void>;
  private readonly isPromptActive: () => boolean | Promise<boolean>;
  private readonly onError: ((error: unknown) => void) | undefined;

  constructor(options: ImInteractionSyncSchedulerOptions) {
    this.sync = options.sync;
    this.isPromptActive = options.isPromptActive;
    this.baseIntervalMs = Math.max(0, Math.floor(options.baseIntervalMs));
    this.maxIntervalMs = Math.max(this.baseIntervalMs, Math.floor(options.maxIntervalMs));
    this.onError = options.onError;
  }

  start(): void {
    if (this.stopped) return;
    this.idlePasses = 0;
    if (this.baseIntervalMs <= 0) return;
    this.schedule(this.baseIntervalMs);
  }

  wake(): void {
    if (this.stopped) return;
    this.idlePasses = 0;
    this.resetAfterPass = true;
    if (this.running) {
      this.dirty = true;
      return;
    }
    this.schedule(0);
  }

  stop(): void {
    this.stopped = true;
    this.dirty = false;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private nextDelayMs(): number {
    if (this.baseIntervalMs <= 0) return 0;
    if (this.idlePasses <= 0) return this.baseIntervalMs;
    const factor = 2 ** Math.min(this.idlePasses, 16);
    return Math.min(this.maxIntervalMs, this.baseIntervalMs * factor);
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.run();
    }, delayMs);
    this.timer.unref?.();
  }

  private async run(): Promise<void> {
    if (this.stopped || this.running) return;
    this.running = true;
    try {
      for (;;) {
        this.dirty = false;
        const forceReset = this.resetAfterPass;
        this.resetAfterPass = false;
        let active = false;
        try {
          active = await this.isPromptActive();
        } catch (error) {
          active = true;
          this.onError?.(error);
        }
        try {
          await this.sync();
        } catch (error) {
          active = true;
          this.onError?.(error);
        }
        if (this.stopped) return;
        if (active || forceReset) this.idlePasses = 0;
        else this.idlePasses += 1;
        if (this.dirty) continue;
        if (this.baseIntervalMs <= 0) return;
        this.schedule(this.nextDelayMs());
        return;
      }
    } finally {
      this.running = false;
    }
  }
}

async function hasEngagedImInteractionSession(
  core: Scope,
  bridge: import('./services/imSession/bridge').ImSessionBridge,
): Promise<boolean> {
  const activeSessionIds = new Set<string>();
  for (const session of core.accessor.get(ISessionManager).list()) {
    const state = session.accessor.get(ISessionActivityView).state();
    if (state.busy || state.executing === true || state.pendingInteraction !== 'none') {
      activeSessionIds.add(session.id);
    }
  }
  if (activeSessionIds.size === 0) return false;
  const snapshot = await bridge.snapshot();
  if (!snapshot.policy.allowed) return false;
  return snapshot.bindings.some((binding) => {
    if (!binding.enabled || binding.pending_reanchor === true) return false;
    if (!binding.mobile_interactions || binding.output_enabled === false) return false;
    if (binding.session_id === undefined || !activeSessionIds.has(binding.session_id)) return false;
    return binding.session_enabled ?? snapshot.policy.default_enabled;
  });
}

async function resolveSeatWorkspacePath(
  core: Scope,
  sessionId: string,
  authority: ExternalDelegationAuthorityConfig | undefined,
): Promise<string | undefined> {
  if (authority?.sessionId === sessionId && authority.sessionBootstrap !== undefined) {
    return authority.sessionBootstrap.workspacePath;
  }
  const summary = await core.accessor.get(ISessionIndex).get(sessionId);
  return summary?.cwd;
}

/**
 * Maximum consecutive `EADDRINUSE` retries when the requested port is busy.
 * Caps the `port + 1` walk so a permanently-saturated range cannot loop
 * forever; 100 matches the v1 server's `PORT_RETRY_LIMIT` and the daemon
 * spawner's own scan window.
 */
export const PORT_RETRY_LIMIT = 100;

export interface ListenWithPortRetryOptions {
  /**
   * Bind attempt — typically `app.listen`. Called with `(host, port)` and
   * resolves with the bound address string on success, or rejects with an
   * `EADDRINUSE` `ErrnoException` when the port is held.
   */
  readonly listen: (host: string, port: number) => Promise<string>;
  readonly host: string;
  readonly port: number;
  readonly logger: ServerLogger;
  /** Override the retry cap — used by tests to keep the walk short. */
  readonly maxRetries?: number;
}

/**
 * Bind the listener, retrying on `port + 1` when the port is held.
 *
 * Why this is the right layer: there is no single-instance lock — every
 * kap-server registers itself under `<home>/server/instances/` instead, so a
 * busy port may be a sibling kimi instance. The `port + 1` walk then serves
 * as the multi-instance coexistence mechanism (the second instance lands on
 * the next free port), and a third-party listener gets the same "port busy ⇒
 * +1" policy as v1.
 *
 * Port `0` (OS-assigned ephemeral) is never retried: the kernel already picks a
 * free port, so `EADDRINUSE` cannot arise from a specific-port conflict.
 */
export async function listenWithPortRetry(
  opts: ListenWithPortRetryOptions,
): Promise<{ address: string; port: number }> {
  if (opts.port === 0) {
    const address = await opts.listen(opts.host, 0);
    return { address, port: 0 };
  }

  const maxRetries = opts.maxRetries ?? PORT_RETRY_LIMIT;
  let port = opts.port;
  for (let attempt = 0; ; attempt++) {
    try {
      const address = await opts.listen(opts.host, port);
      if (port !== opts.port) {
        opts.logger.warn(
          { requestedPort: opts.port, port, host: opts.host },
          'requested port was busy; server bound to a higher port',
        );
      }
      return { address, port };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EADDRINUSE' || attempt >= maxRetries || port >= 65535) {
        throw error;
      }
      const next = port + 1;
      opts.logger.warn(
        { host: opts.host, port, next },
        'port in use by another process, trying next port',
      );
      port = next;
    }
  }
}
