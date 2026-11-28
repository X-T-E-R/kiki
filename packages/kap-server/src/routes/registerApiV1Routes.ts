import type { IncomingMessage } from 'node:http';
import { IBootstrapService, IConfigService, ISessionActivityView, ISessionManager, type Scope } from '@kiki/agent-core-v2';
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
import type { FastifyInstance } from 'fastify';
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
import { liveWireSession, registerSessionsRoutes, sendSessionError } from './sessions';
import { registerSidebarRoutes } from './sidebar';
import { registerShippedAgentProfilesRoute } from './shippedAgentProfiles';
import { registerShutdownRoutes } from './shutdown';
import { registerDesktopLifecycleRoutes } from './desktopLifecycle';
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

interface ApiV1AppHost {
  register(
    plugin: (apiV1: ApiV1RouteHost) => Promise<void> | void,
    opts: { prefix: string },
  ): unknown;
}

interface ApiV1RouteHost {
  get(
    path: string,
    options: { schema?: Record<string, unknown> },
    handler: (req: { id: string; raw: IncomingMessage }, reply: { send(payload: unknown): unknown }) => unknown,
  ): unknown;
}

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
  app: ApiV1AppHost,
  core: Scope,
  opts: RegisterApiV1RoutesOptions,
): Promise<MintPluginPanelDocument> {
  const mintPanelDocument = registerPluginPanelDocuments(app as unknown as FastifyInstance);
  if (opts.enableShutdown !== false) {
    registerDesktopLifecycleRoutes(app as unknown as Parameters<typeof registerDesktopLifecycleRoutes>[0], core,
      { serverId: opts.serverId, onShutdown: opts.onShutdown, pathPrefix: '/api', explicitExitPath: opts.explicitExitPath, pid: opts.pid, startedAt: Date.parse(opts.startedAt) });
  }
  const desktopBootstrap = core.accessor.get(IBootstrapService);
  const desktopMainHome = desktopBootstrap.baseHomeDir ?? desktopBootstrap.homeDir;
  const desktopTunnels = new DesktopSshTunnelManager();
  const desktopPluginFocus = new PluginFocusService();
  const desktopFocusPoller = new PluginFocusPoller({
    focus: desktopPluginFocus,
    mainHomeDir: desktopMainHome,
    currentSpaceId: desktopBootstrap.spaceId ?? 'main',
  });
  desktopFocusPoller.start();
  opts.shutdownSignal?.addEventListener('abort', () => { void desktopTunnels.shutdown().catch(() => undefined); }, { once: true });
  (app as unknown as FastifyInstance).addHook('onClose', async () => {
    await desktopFocusPoller.stop().catch(() => undefined);
    await desktopTunnels.shutdown().catch(() => undefined);
  });
  registerLocalHomesRoutes(app as unknown as FastifyInstance, core);
  await app.register(
    async (apiV1) => {
      registerHealthRoute(apiV1);

      registerDesktopSshRoutes(apiV1 as unknown as Parameters<typeof registerDesktopSshRoutes>[0], {
        profiles: new DesktopSshProfileStore({ filePath: defaultDesktopSshProfilePath(desktopMainHome) }),
        tunnels: desktopTunnels,
        homeId: desktopBootstrap.spaceId ?? 'main',
      });
      registerDesktopSpacesRoutes(apiV1 as unknown as Parameters<typeof registerDesktopSpacesRoutes>[0], {
        spaces: new LocalSpacesService({
          mainHomeDir: desktopMainHome,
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
        registerDebugRoutes(
          apiV1 as unknown as Parameters<typeof registerDebugRoutes>[0],
          core,
          opts.transcriptService,
        );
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

      registerAuthRoute(apiV1 as unknown as Parameters<typeof registerAuthRoute>[0], core);
      registerLeaseRoutes(apiV1 as unknown as Parameters<typeof registerLeaseRoutes>[0], opts.leaseRegistry);
      registerAgentProfilesRoute(
        apiV1 as unknown as Parameters<typeof registerAgentProfilesRoute>[0],
        core,
      );
      registerShippedAgentProfilesRoute(
        apiV1 as unknown as Parameters<typeof registerShippedAgentProfilesRoute>[0],
        core,
      );
      registerOAuthRoutes(apiV1 as unknown as Parameters<typeof registerOAuthRoutes>[0], core);
      registerConfigRoutes(apiV1 as unknown as Parameters<typeof registerConfigRoutes>[0], core);
      registerHomesRoutes(apiV1 as unknown as Parameters<typeof registerHomesRoutes>[0], core);
      registerWorkPresetRoutes(apiV1 as unknown as Parameters<typeof registerWorkPresetRoutes>[0], core, { marketplaceUrl: opts.pluginMarketplaceUrl });
      registerNbSearchRoutes(apiV1 as unknown as Parameters<typeof registerNbSearchRoutes>[0], core);
      registerRequestIdentityRoutes(apiV1 as unknown as Parameters<typeof registerRequestIdentityRoutes>[0], core);
      registerSecretsRoutes(apiV1 as unknown as Parameters<typeof registerSecretsRoutes>[0], core, opts.notifications);
      registerNotificationRoutes(apiV1 as unknown as Parameters<typeof registerNotificationRoutes>[0], opts.notifications);
      if (opts.imSessions !== undefined) registerImSessionRoutes(apiV1 as unknown as Parameters<typeof registerImSessionRoutes>[0], opts.imSessions);
      registerModelCatalogRoutes(
        apiV1 as unknown as Parameters<typeof registerModelCatalogRoutes>[0],
        core,
      );
      registerSessionsRoutes(
        apiV1 as unknown as Parameters<typeof registerSessionsRoutes>[0],
        core,
        opts.broadcaster,
        opts.onWorkspaceServed,
        opts.leaseRegistry,
        opts.externalClients,
      );
      registerSessionModelsRoutes(
        apiV1 as unknown as Parameters<typeof registerSessionModelsRoutes>[0],
        core,
        opts.providerQuota,
      );
      registerSidebarRoutes(
        apiV1 as unknown as Parameters<typeof registerSidebarRoutes>[0],
        core,
        opts.broadcaster,
        { serverHomeId: opts.serverHomeId },
      );
      registerAutoCompactRoutes(apiV1 as unknown as Parameters<typeof registerAutoCompactRoutes>[0], core);
      registerContextStrategyRoutes(apiV1 as unknown as Parameters<typeof registerContextStrategyRoutes>[0], core);
      registerAgentHooksRoutes(apiV1 as unknown as Parameters<typeof registerAgentHooksRoutes>[0], core);
      registerAgentPromoteRoutes(
        apiV1 as unknown as Parameters<typeof registerAgentPromoteRoutes>[0],
        core,
        (handle) => liveWireSession(core, handle, opts.broadcaster),
        sendSessionError,
      );
      registerRuntimeRoutes(apiV1 as unknown as Parameters<typeof registerRuntimeRoutes>[0], core);
      registerSessionExportRoute(
        apiV1 as unknown as Parameters<typeof registerSessionExportRoute>[0],
        core,
        { hostIdentity: opts.hostIdentity },
      );
      registerSkillsRoutes(apiV1 as unknown as Parameters<typeof registerSkillsRoutes>[0], core, opts.transcriptService);
      registerSkinsRoutes(
        apiV1 as unknown as Parameters<typeof registerSkinsRoutes>[0],
        core,
        { themesDir: opts.themesDir },
      );
      registerAppearanceRoutes(apiV1 as unknown as Parameters<typeof registerAppearanceRoutes>[0], core, { themesDir: opts.themesDir });
      registerCapabilitiesRoutes(
        apiV1 as unknown as Parameters<typeof registerCapabilitiesRoutes>[0],
        core,
      );
      registerComputerExecutorRoutes(
        apiV1 as unknown as Parameters<typeof registerComputerExecutorRoutes>[0],
        core,
      );
      registerOutputLayerRoutes(apiV1 as unknown as Parameters<typeof registerOutputLayerRoutes>[0], core);
      registerLlmCompleteRoutes(
        apiV1 as unknown as Parameters<typeof registerLlmCompleteRoutes>[0],
        core,
        opts.broadcaster,
      );
      registerInteractionsRoutes(apiV1 as unknown as Parameters<typeof registerInteractionsRoutes>[0], core);
      registerRawEventsRoutes(
        apiV1 as unknown as Parameters<typeof registerRawEventsRoutes>[0],
        core,
        opts.broadcaster,
        opts.notifications,
        opts.shutdownSignal,
      );
      registerPluginsRoutes(apiV1 as unknown as Parameters<typeof registerPluginsRoutes>[0], core, {
        marketplaceUrl: opts.pluginMarketplaceUrl,
        serverToken: opts.pluginBridgeServerToken,
        mintPanelDocument,
      });
      registerPluginBrokerRoutes(apiV1 as unknown as Parameters<typeof registerPluginBrokerRoutes>[0], core);
      registerHarnessQuotaRoutes(apiV1 as unknown as Parameters<typeof registerHarnessQuotaRoutes>[0], core);
      registerPluginUsageRoutes(apiV1 as unknown as Parameters<typeof registerPluginUsageRoutes>[0], core);
      registerOptionalCapabilityRoutes(apiV1 as unknown as Parameters<typeof registerOptionalCapabilityRoutes>[0], core);
      registerMessagesRoutes(
        apiV1 as unknown as Parameters<typeof registerMessagesRoutes>[0],
        {
          core,
          broadcaster: opts.broadcaster,
          transcriptService: opts.transcriptService,
        },
      );
      registerSearchRoutes(apiV1 as unknown as Parameters<typeof registerSearchRoutes>[0], core);
      registerSshRoutes(apiV1 as unknown as Parameters<typeof registerSshRoutes>[0], core);
      registerBrowserRoutes(apiV1 as unknown as Parameters<typeof registerBrowserRoutes>[0], core);
      registerMemoryRoutes(apiV1 as unknown as Parameters<typeof registerMemoryRoutes>[0], core);
      registerCronRoutes(apiV1 as unknown as Parameters<typeof registerCronRoutes>[0], core);
      registerTasksRoutes(apiV1 as unknown as Parameters<typeof registerTasksRoutes>[0], core);
      registerApprovalsRoutes(
        apiV1 as unknown as Parameters<typeof registerApprovalsRoutes>[0],
        core,
      );
      registerQuestionsRoutes(
        apiV1 as unknown as Parameters<typeof registerQuestionsRoutes>[0],
        core,
      );
      registerPromptsRoutes(
        apiV1 as unknown as Parameters<typeof registerPromptsRoutes>[0],
        core,
        opts.transcriptService,
      );
      registerWorkspacesRoutes(
        apiV1 as unknown as Parameters<typeof registerWorkspacesRoutes>[0],
        core,
        opts.onWorkspaceRemoved,
      );
      registerWorktreeRoutes(apiV1 as unknown as Parameters<typeof registerWorktreeRoutes>[0], core);
      registerWorkspaceFsRoutes(
        apiV1 as unknown as Parameters<typeof registerWorkspaceFsRoutes>[0],
        core,
      );
      registerFilesRoutes(apiV1 as unknown as Parameters<typeof registerFilesRoutes>[0], core);
      registerPersonasRoutes(
        apiV1 as unknown as Parameters<typeof registerPersonasRoutes>[0],
        core,
        opts.broadcaster,
      );
      registerRecipesRoutes(apiV1 as unknown as Parameters<typeof registerRecipesRoutes>[0], core);
      registerBotRoomRoutes(apiV1 as unknown as Parameters<typeof registerBotRoomRoutes>[0], core);
      registerSessionMediaRoutes(
        apiV1 as unknown as Parameters<typeof registerSessionMediaRoutes>[0],
        core,
        opts.transcriptService,
      );
      registerDocumentPreviewRoutes(
        apiV1 as unknown as Parameters<typeof registerDocumentPreviewRoutes>[0],
        core,
        opts.allowExternalHostDocumentPaths === true,
        opts.transcriptService,
      );
      registerFsRoutes(apiV1 as unknown as Parameters<typeof registerFsRoutes>[0], core);
      registerGuiStoreRoutes(apiV1 as unknown as Parameters<typeof registerGuiStoreRoutes>[0], opts.guiStore);
      registerShortcutRoutes(apiV1 as unknown as Parameters<typeof registerShortcutRoutes>[0], opts.guiStore);
      registerToolsRoutes(apiV1 as unknown as Parameters<typeof registerToolsRoutes>[0], core);
      if (opts.enableTerminals !== false) {
        registerTerminalsRoutes(
          apiV1 as unknown as Parameters<typeof registerTerminalsRoutes>[0],
          core,
        );
      }
      registerConnectionsRoutes(
        apiV1 as unknown as Parameters<typeof registerConnectionsRoutes>[0],
        opts.connectionRegistry,
      );
      registerSnapshotRoutes(apiV1 as unknown as Parameters<typeof registerSnapshotRoutes>[0], {
        core,
        broadcaster: opts.broadcaster,
      });
      registerTranscriptRoutes(apiV1 as unknown as Parameters<typeof registerTranscriptRoutes>[0], {
        core,
        transcriptService: opts.transcriptService,
      });
      registerThreadsRoutes(
        apiV1 as unknown as Parameters<typeof registerThreadsRoutes>[0],
        core,
        opts.shutdownSignal,
      );
      if (opts.enableShutdown !== false) {
        registerShutdownRoutes(apiV1 as unknown as Parameters<typeof registerShutdownRoutes>[0], {
          onShutdown: opts.onShutdown,
        });
      }
      await registerApiV2RouteSet(apiV1 as unknown, core, opts.apiV2);
    },
    { prefix: '/api' },
  );
  return mintPanelDocument;
}

function registerHealthRoute(apiV1: ApiV1RouteHost): void {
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
