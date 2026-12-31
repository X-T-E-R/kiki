import type { IncomingMessage } from 'node:http';
import { IBootstrapService, IConfigService, ISessionActivityView, ISessionManager, IWorkAdmissionService, type Scope } from '@kiki/agent-core-v2';
import { FiberState } from '@kiki/agent-core-v2/_base/di/fiber';
import { IFeatureManager } from '@kiki/agent-core-v2/app/feature/featureManager';
import { IFlagService } from '@kiki/agent-core-v2/app/flag/flag';
import type { KimiHostIdentity } from '@kiki/oauth';

import { okEnvelope } from '../envelope';
import type { ExternalDelegationState, MetaFeature } from '@kiki/protocol';
import { type IConnectionRegistry } from '../transport/ws/connectionRegistry';
import { type SessionEventBroadcaster } from '../transport/ws/v1/sessionEventBroadcaster';
import type { TranscriptService } from '../services/transcript/transcriptService';
import type { LeaseRegistry } from '../services/leaseRegistry';
import { registerAgentProfilesRoute } from './agentProfiles';
import { registerAutoCompactRoutes } from './autoCompact';
import { registerContextStrategyRoutes } from './contextStrategy';
import { registerAgentHooksRoutes, registerAgentPromoteRoutes } from './agents';
import { registerLeaseRoutes } from './leases';
import { registerApprovalsRoutes } from './approvals';
import { registerAuthRoute } from './auth';
import { registerCapabilitiesRoutes } from './capabilities';
import { registerComputerExecutorRoutes } from './computerExecutor';
import { registerConfigRoutes } from './config';
import { registerConnectionsRoutes } from './connections';
import { registerCronRoutes } from './cron';
import { registerFilesRoutes } from './files';
import { registerPersonasRoutes } from './personas';
import { registerRecipesRoutes } from './recipes';
import { registerBotRoomRoutes } from './botRooms';
import { registerFsRoutes } from './fs';
import { registerGuiStoreRoutes } from './guiStore';
import { registerShortcutRoutes } from './shortcuts';
import { registerHomesRoutes } from './homes';
import { registerWorkPresetRoutes } from './workPresets';
import { registerMessagesRoutes } from './messages';
import type { IGuiStoreService } from '../services/guiStore/guiStore';
import { registerDebugRoutes } from '../transport/registerDebugRoutes';
import { registerMetaRoute } from './meta';
import { registerMemoryRoutes } from './memory';
import { registerModelAliasRoutes } from './modelAliases';
import { registerModelCatalogRoutes } from './modelCatalog';
import { registerNbSearchRoutes } from './nbSearch';
import { registerRequestIdentityRoutes } from './requestIdentity';
import { registerSecretsRoutes } from './secrets';
import { registerNotificationRoutes } from './notifications';
import { registerImSessionRoutes } from './imSessions';
import type { NotificationService } from '../services/notifications/notificationService';
import type { ImSessionBridge } from '../services/imSession/bridge';
import { registerOAuthRoutes } from './oauth';
import { registerPluginsRoutes } from './plugins';
import { registerPluginPanelDocuments, type MintPluginPanelDocument } from './pluginPanelDocuments';
import type { RouteHost } from '../middleware/routeHost';
import { registerPluginBrokerRoutes } from './pluginBroker';
import { registerHarnessQuotaRoutes } from './harnessQuota';
import { registerPluginUsageRoutes } from './pluginUsage';
import { registerOptionalCapabilityRoutes } from './optionalCapabilities';
import { registerOutputLayerRoutes } from './outputLayer';
import { registerLlmCompleteRoutes } from './llmComplete';
import { registerInteractionsRoutes } from './interactions';
import { registerRawEventsRoutes } from './events';
import { registerPromptsRoutes } from './prompts';
import { registerQuestionsRoutes } from './questions';
import { registerRuntimeRoutes } from './runtime';
import { registerSearchRoutes } from './search';
import { registerSshRoutes } from './ssh';
import { registerBrowserRoutes } from './browser';
import { registerSessionMediaRoutes } from './sessionMedia';
import { registerSessionModelsRoutes } from './sessionModels';
import type { ProviderQuotaService } from '../usage/quota/service';
import { registerDocumentPreviewRoutes } from './documentPreview';
import { registerSessionExportRoute } from './sessionExport';
import { liveWireSession, mapSessionError, registerSessionsRoutes, sendSessionError } from './sessions';
import { SessionCreateReceiptStore } from '../services/sessionCreateReceipt';
import { registerSidebarRoutes } from './sidebar';
import { registerShippedAgentProfilesRoute } from './shippedAgentProfiles';
import { registerShutdownRoutes } from './shutdown';
import { desktopPendingWork, registerDesktopLifecycleRoutes } from './desktopLifecycle';
import { registerDesktopSshRoutes } from './desktopSsh';
import { registerDesktopSpacesRoutes } from './desktopSpaces';
import { registerLocalHomesRoutes } from './localHomes';
import { DesktopSshProfileStore, defaultDesktopSshProfilePath } from '../services/desktopSsh/profileStore';
import { DesktopSshTunnelManager } from '../services/desktopSsh/tunnelManager';
import { PluginFocusPoller } from '../services/pluginFocus/pluginFocusPoller';
import { LocalSpacesService } from '../services/localSpaces/localSpacesService';
import { PluginFocusService } from '../services/pluginFocus/pluginFocusService';
import { registerSnapshotRoutes } from './snapshot';
import { registerSkillsRoutes } from './skills';
import { registerSkinsRoutes } from './skins';
import { registerAppearanceRoutes } from './appearance';
import { registerTasksRoutes } from './tasks';
import { registerTerminalsRoutes } from './terminals';
import { registerToolsRoutes } from './tools';
import { registerTranscriptRoutes } from './transcript';
import { registerThreadsRoutes } from './threads';
import { registerWorkspaceFsRoutes } from './workspaceFs';
import { registerWorkspacesRoutes } from './workspaces';
import { registerWorktreeRoutes } from './worktrees';
import { registerApiV2RouteSet, type RegisterApiV2RoutesOptions } from './registerApiV2Routes';

export interface RegisterApiV1RoutesOptions {
  readonly serverVersion: string;
  readonly buildId?: string;
  readonly buildChannel?: string;
  readonly serverId: string;
  readonly serverHomeId?: string;
  readonly startedAt: string;
  readonly hostIdentity: KimiHostIdentity;
  readonly debugEndpoints?: boolean;
  readonly enableShutdown?: boolean;
  readonly enableTerminals?: boolean;
  readonly terminalTransportAllowed: (request: IncomingMessage) => boolean;
  readonly allowExternalHostDocumentPaths?: boolean;
  readonly guiStore: IGuiStoreService;
  readonly notifications: NotificationService;
  readonly afterFirstView?: Promise<void>;
  readonly imSessions?: ImSessionBridge;
  readonly providerQuota?: ProviderQuotaService;
  /** Directory holding user theme/skin files; `<homeDir>/themes` in production. */
  readonly themesDir: string;
  readonly onShutdown: (reason?: 'shutdown' | 'desktop-lifecycle') => void;
  readonly explicitExitPath: string;
  readonly pid: number;
  readonly shutdownSignal?: AbortSignal;
  readonly connectionRegistry: IConnectionRegistry;
  readonly broadcaster: SessionEventBroadcaster;
  readonly transcriptService: TranscriptService;
  readonly externalClients?: import('../externalClients/host').ExternalClientHost;
  readonly leaseRegistry: LeaseRegistry;
  readonly onWorkspaceServed: (workspace: string) => void | Promise<void>;
  readonly onWorkspaceRemoved?: (workspace: string) => void | Promise<void>;
  /**
   * Catalog URL resolver for the `/plugins/marketplace` route. `undefined`
   * means no marketplace is configured (option, env, and config.toml all
   * empty) and the route reports `{ configured: false }` without fetching.
   */
  readonly pluginMarketplaceUrl: () => string | undefined;
  readonly pluginBridgeServerToken: () => string;
  /**
   * Surface `dangerous_bypass_auth` in the `/meta` payload. Set by `start.ts`
   * from the `disableAuth` server option (the `--dangerous-bypass-auth` CLI
   * flag).
   */
  readonly dangerousBypassAuth?: boolean;
  readonly externalDelegation: ExternalDelegationState;
  readonly apiV2?: RegisterApiV2RoutesOptions;
  /**
   * Custom browser tab title for this instance, surfaced as `web_title` in the
   * `/meta` payload. Set by `start.ts` from the `webTitle` server option (the
   * CLI's `--web-title` flag).
   */
  readonly webTitle?: string;
}

export async function registerApiV1Routes(
  app: RouteHost,
  core: Scope,
  opts: RegisterApiV1RoutesOptions,
): Promise<MintPluginPanelDocument> {
  const mintPanelDocument = registerPluginPanelDocuments(app);
  const desktopShutdown = new AbortController();
  const desktopBootstrap = core.accessor.get(IBootstrapService);
  if (opts.enableShutdown !== false) {
    registerDesktopLifecycleRoutes(app, {
      managed: desktopBootstrap.getEnv('KIKI_DESKTOP_BUNDLED') === '1' || desktopBootstrap.getEnv('KIKI_RUNTIME_MANAGED') === '1',
      homeId: desktopBootstrap.spaceId ?? 'main',
      pendingWork: () => desktopPendingWork(core), admission: core.accessor.get(IWorkAdmissionService),
    }, {
      serverId: opts.serverId, pathPrefix: '/api', explicitExitPath: opts.explicitExitPath, pid: opts.pid, startedAt: Date.parse(opts.startedAt),
      onShutdown: reason => {
        desktopShutdown.abort();
        opts.onShutdown(reason);
      },
    });
  }
  const desktopMainHome = desktopBootstrap.baseHomeDir ?? desktopBootstrap.homeDir;
  const desktopTunnels = new DesktopSshTunnelManager();
  const desktopPluginFocus = new PluginFocusService();
  const desktopFocusPoller = new PluginFocusPoller({
    focus: desktopPluginFocus,
    mainHomeDir: desktopMainHome,
    currentHomeDir: desktopBootstrap.homeDir,
    currentSpaceId: desktopBootstrap.spaceId ?? 'main',
  });
  desktopFocusPoller.start();
  opts.shutdownSignal?.addEventListener('abort', () => { void desktopTunnels.shutdown().catch(() => undefined); }, { once: true });
  app.addHook('onClose', async () => {
    await desktopFocusPoller.stop().catch(() => undefined);
    await desktopTunnels.shutdown().catch(() => undefined);
  });
  registerLocalHomesRoutes(app, core);
  await app.register(
    async (apiV1) => {
      registerHealthRoute(apiV1);

      registerDesktopSshRoutes(apiV1, {
        profiles: new DesktopSshProfileStore({ filePath: defaultDesktopSshProfilePath(desktopMainHome) }),
        tunnels: desktopTunnels,
        homeId: desktopBootstrap.spaceId ?? 'main',
      });
      registerDesktopSpacesRoutes(apiV1, {
        spaces: new LocalSpacesService({
          mainHomeDir: desktopMainHome,
          currentHomeDir: desktopBootstrap.homeDir,
          currentSpaceId: desktopBootstrap.spaceId ?? 'main',
          desktopManaged: desktopBootstrap.getEnv('KIKI_DESKTOP_BUNDLED') === '1' || desktopBootstrap.getEnv('KIKI_RUNTIME_MANAGED') === '1',
          readBusySessions: async (homeDir) => {
            if (homeDir !== desktopBootstrap.homeDir) return undefined;
            const sessions = core.accessor.get(ISessionManager);
            let busy = 0;
            let needsYou = 0;
            const needsYouSessionIds: string[] = [];
            for (const session of new Set([...sessions.list(), ...sessions.listEphemeral()])) {
              const state = session.accessor.get(ISessionActivityView).state();
              if (state.pendingInteraction !== 'none') {
                needsYou += 1;
                needsYouSessionIds.push(session.id);
              } else if (state.busy) {
                busy += 1;
              }
            }
            return { busy, needsYou, needsYouSessionIds };
          },
        }),
        pluginFocus: desktopPluginFocus,
      });

      if (opts.debugEndpoints === true) {
        registerDebugRoutes(apiV1, core, opts.transcriptService);
      }

      registerMetaRoute(apiV1, {
        serverVersion: opts.serverVersion,
        buildId: opts.buildId,
        buildChannel: opts.buildChannel,
        serverId: opts.serverId,
        desktopManaged: core.accessor.get(IBootstrapService).getEnv('KIKI_DESKTOP_BUNDLED') === '1',
        serverHomeId: opts.serverHomeId,
        currentSpaceId: core.accessor.get(IBootstrapService).spaceId ?? 'main',
        startedAt: opts.startedAt,
        enableTerminals: opts.enableTerminals !== false,
        terminalTransportAllowed: opts.terminalTransportAllowed,
        dangerousBypassAuth: opts.dangerousBypassAuth === true,
        externalDelegation: opts.externalDelegation,
        webTitle: opts.webTitle,
        getExperimentalFlags: async () => {
          await core.accessor.get(IConfigService).ready;
          return core.accessor.get(IFlagService).snapshot();
        },
        getFeatures: () =>
          core.accessor
            .get(IFeatureManager)
            .units()
            .map((unit) => ({
              name: unit.name,
              state: FiberState[unit.state] as MetaFeature['state'],
              meta: unit.meta,
            })),
      });

      registerAuthRoute(apiV1, core);
      registerLeaseRoutes(apiV1, opts.leaseRegistry);
      registerAgentProfilesRoute(apiV1, core);
      registerShippedAgentProfilesRoute(apiV1, core);
      registerOAuthRoutes(apiV1, core);
      registerConfigRoutes(apiV1, core);
      registerHomesRoutes(apiV1, core, undefined, opts.afterFirstView);
      registerWorkPresetRoutes(apiV1, core, { marketplaceUrl: opts.pluginMarketplaceUrl });
      registerNbSearchRoutes(apiV1, core);
      registerRequestIdentityRoutes(apiV1, core);
      registerSecretsRoutes(apiV1, core, opts.notifications);
      registerNotificationRoutes(apiV1, opts.notifications);
      if (opts.imSessions !== undefined) registerImSessionRoutes(apiV1, opts.imSessions);
      registerModelCatalogRoutes(apiV1, core);
      registerModelAliasRoutes(apiV1, core);
      const createReceipts = new SessionCreateReceiptStore(core);
      let prefetchAvailable = true;
      void opts.afterFirstView?.then(() => { prefetchAvailable = false; });
      registerSessionsRoutes(
        apiV1,
        core,
        opts.broadcaster,
        opts.onWorkspaceServed,
        opts.leaseRegistry,
        opts.externalClients,
        createReceipts,
        (sessionId) => {
          if (!prefetchAvailable) return;
          prefetchAvailable = false;
          void opts.transcriptService.readColdPageSnapshot(sessionId, 'main',
            snapshot => snapshot, opts.shutdownSignal, false, undefined, false, true,
          ).catch((error: unknown) => {
            if (!opts.shutdownSignal?.aborted) apiV1.log.warn({ error }, 'initial transcript prefetch failed');
          });
        },
      );
      registerSessionModelsRoutes(apiV1, core, opts.providerQuota);
      registerSidebarRoutes(apiV1, core, opts.broadcaster, { serverHomeId: opts.serverHomeId });
      registerAutoCompactRoutes(apiV1, core);
      registerContextStrategyRoutes(apiV1, core);
      registerAgentHooksRoutes(apiV1, core);
      registerAgentPromoteRoutes(
        apiV1,
        core,
        (handle) => liveWireSession(core, handle, opts.broadcaster),
        sendSessionError,
        { createReceipts, mapError: mapSessionError },
      );
      registerRuntimeRoutes(apiV1, core);
      registerSessionExportRoute(apiV1, core, { hostIdentity: opts.hostIdentity });
      registerSkillsRoutes(apiV1, core, opts.transcriptService);
      registerSkinsRoutes(apiV1, core, { themesDir: opts.themesDir });
      registerAppearanceRoutes(apiV1, core, { themesDir: opts.themesDir });
      registerCapabilitiesRoutes(apiV1, core);
      registerComputerExecutorRoutes(apiV1, core);
      registerOutputLayerRoutes(apiV1, core);
      registerLlmCompleteRoutes(apiV1, core, opts.broadcaster);
      registerInteractionsRoutes(apiV1, core);
      registerRawEventsRoutes(
        apiV1,
        core,
        opts.broadcaster,
        opts.notifications,
        opts.shutdownSignal,
      );
      registerPluginsRoutes(apiV1, core, {
        marketplaceUrl: opts.pluginMarketplaceUrl,
        serverToken: opts.pluginBridgeServerToken,
        mintPanelDocument,
      });
      registerPluginBrokerRoutes(apiV1, core, desktopShutdown.signal);
      registerHarnessQuotaRoutes(apiV1, core);
      registerPluginUsageRoutes(apiV1, core);
      registerOptionalCapabilityRoutes(apiV1, core);
      registerMessagesRoutes(apiV1, {
        core,
        broadcaster: opts.broadcaster,
        transcriptService: opts.transcriptService,
      });
      registerSearchRoutes(apiV1, core);
      registerSshRoutes(apiV1, core);
      registerBrowserRoutes(apiV1, core);
      registerMemoryRoutes(apiV1, core);
      registerCronRoutes(apiV1, core);
      registerTasksRoutes(apiV1, core);
      registerApprovalsRoutes(apiV1, core);
      registerQuestionsRoutes(apiV1, core);
      registerPromptsRoutes(apiV1, core, opts.transcriptService);
      registerWorkspacesRoutes(apiV1, core, opts.onWorkspaceRemoved);
      registerWorktreeRoutes(apiV1, core);
      registerWorkspaceFsRoutes(apiV1, core);
      registerFilesRoutes(apiV1, core);
      registerPersonasRoutes(apiV1, core, opts.broadcaster);
      registerRecipesRoutes(apiV1, core);
      registerBotRoomRoutes(apiV1, core);
      registerSessionMediaRoutes(apiV1, core, opts.transcriptService);
      registerDocumentPreviewRoutes(
        apiV1,
        core,
        opts.allowExternalHostDocumentPaths === true,
        opts.transcriptService,
      );
      registerFsRoutes(apiV1, core);
      registerGuiStoreRoutes(apiV1, opts.guiStore);
      registerShortcutRoutes(apiV1, opts.guiStore);
      registerToolsRoutes(apiV1, core);
      if (opts.enableTerminals !== false) {
        registerTerminalsRoutes(apiV1, core);
      }
      registerConnectionsRoutes(apiV1, opts.connectionRegistry);
      registerSnapshotRoutes(apiV1, {
        core,
        broadcaster: opts.broadcaster,
      });
      registerTranscriptRoutes(apiV1, {
        core,
        transcriptService: opts.transcriptService,
      });
      registerThreadsRoutes(apiV1, core, opts.shutdownSignal);
      if (opts.enableShutdown !== false) {
        registerShutdownRoutes(apiV1, {
          onShutdown: opts.onShutdown,
        });
      }
      await registerApiV2RouteSet(apiV1, core, opts.apiV2);
    },
    { prefix: '/api' },
  );
  return mintPanelDocument;
}

function registerHealthRoute(apiV1: RouteHost): void {
  apiV1.get(
    '/healthz',
    {
      schema: {
        description: 'Health check',
        response: {
          200: {
            type: 'object',
            properties: {
              code: { type: 'number' },
              msg: { type: 'string' },
              data: {
                type: 'object',
                properties: { ok: { type: 'boolean' } },
              },
              request_id: { type: 'string' },
            },
          },
        },
      },
    },
    async (req, reply) => {
      return reply.send(okEnvelope({ ok: true }, req.id));
    },
  );
}
