import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

import {
  computeUpdateStatus,
  ErrorCodes as DomainErrorCodes,
  Error2,
  IPluginService,
  IPluginUsageService,
  IPluginHostService,
  IPluginSettingsService,
  IModelCatalog,
  ISessionIndex,
  ISessionManager,
  ISessionMetadata,
  IAtomicDocumentStore,
  IWorkspaceInstanceManager,
  IWorkspaceService,
  panelDocument,
  relevantPlugins,
  pluginRelevanceSignalsSchema,
  PluginErrors,
  isError2,
  nonemptyMarketplaceSource,
  isMarketplaceEntryInstallable,
  parseManifest,
  parsePluginMarketplace,
  readPluginMarketplace,
  withLatestVersions,
  type MarketplaceLocation,
  type PluginMarketplace,
  type PluginMarketplaceEntry,
  type Scope,
} from '@kiki/agent-core-v2';
import { readDefaultPluginCatalog } from '@kiki/agent-core-v2/app/plugin/defaultCatalog';
import { pluginModelCatalog } from '@kiki/agent-core-v2/app/plugin/pluginModelCatalog';
import { z } from 'zod';
import {
  pluginSettingsResponseSchema,
  pluginSettingsPatchSchema,
  pluginPrerequisiteInstallSchema,
  pluginNavigationSchema,
  pluginModelCatalogSchema,
  pluginPanelSummarySchema,
  pluginPanelHostDocumentSchema,
  pluginPanelHostRequestSchema,
  pluginPanelBridgeResponseSchema,
  ErrorCode,
  installPluginRequestSchema,
  listPluginsResponseSchema,
  pluginInfoParamSchema,
  pluginInfoSchema,
  pluginMarketplaceResponseSchema,
  pluginMarketplaceEntrySchema,
  pluginInstallPlanSchema,
  pluginPreviewRequestSchema,
  pluginIdParamSchema,
  pluginSummarySchema,
  type PluginMarketplaceEntryWire,
} from '@kiki/protocol';

import { errEnvelope, okEnvelope } from '../envelope';
import { withReplyCloseSignal } from '../procedures/requestSignal';
import { defineRoute } from '../middleware/defineRoute';
import { mountRoute, type RouteHost } from '../middleware/routeHost';
import { authenticatedForwardHeaders } from '../middleware/auth';
import type { MintPluginPanelDocument } from './pluginPanelDocuments';
import { parseActionSuffix } from './action-suffix';
import { resolvePluginUsageWorkspace } from './pluginUsage';
import { peerAudience } from '../services/connections/audience';
import { webPrincipal } from '../services/webAccess';
import { sessionCreateConnectionScope } from '../services/sessionCreateReceipt';

export function panelPrincipal(request: object): string {
  return sessionCreateConnectionScope({ peer: peerAudience(request)?.grantId, web: webPrincipal(request)?.sessionId });
}

const pluginContextQuery = z.object({ workspace_id: z.string().min(1).optional(), session_id: z.string().min(1).optional() }).refine((query) => query.workspace_id === undefined || query.session_id === undefined);
export async function pluginContextWorkspace(core: Scope, query: { workspace_id?: string; session_id?: string }): Promise<string | undefined> {
  const target = query.session_id !== undefined ? { session_id: query.session_id } : query.workspace_id !== undefined ? { workspace_id: query.workspace_id } : undefined;
  if (target === undefined) return undefined;
  const workspace = await resolvePluginUsageWorkspace(core, target);
  if (workspace === undefined) throw new Error2(DomainErrorCodes.REQUEST_INVALID, query.session_id ? 'Session not found' : 'Plugin workspace target was not found');
  if (query.workspace_id !== undefined && query.workspace_id !== workspace.id) throw new Error2(DomainErrorCodes.REQUEST_INVALID, 'Session workspace does not match');
  return workspace.id;
}

const PLUGIN_ACTIONS = ['enable', 'disable', 'remove', 'rollback', 'reload', 'install-prerequisite', 'dismiss-recommendation'] as const;

const MARKETPLACE_FETCH_TIMEOUT_MS = 10_000;

function fetchWithTimeout(...args: Parameters<typeof fetch>): Promise<Response> {
  const [input, init] = args;
  return fetch(input, { ...init, signal: AbortSignal.timeout(MARKETPLACE_FETCH_TIMEOUT_MS) });
}

export interface PluginsRouteOptions {
  /**
   * Catalog URL resolver, invoked per request so a config.toml or env change is
   * reflected without a restart. `undefined` selects the bundled official
   * catalog without fetching; an explicit source fully overrides that catalog.
   */
  readonly marketplaceUrl: () => string | undefined;
  readonly serverToken: () => string;
  readonly mintPanelDocument: MintPluginPanelDocument;
  readonly fetchImpl?: typeof fetch;
}

export function registerPluginsRoutes(
  app: RouteHost,
  core: Scope,
  opts: PluginsRouteOptions,
): void {
  const navigationRoute = defineRoute({ method: 'GET', path: '/plugins/navigation', success: { data: pluginNavigationSchema }, errors: {},
    description: 'Read the latest live-session focus request from an App plugin', tags: ['plugins'] }, (req, reply) => {
      reply.send(okEnvelope({ request: core.accessor.get(IPluginHostService).navigation() }, req.id));
    });
  mountRoute(app, navigationRoute);
  const marketplaceRoute = defineRoute(
    {
      method: 'GET',
      path: '/plugins/marketplace',
      success: { data: pluginMarketplaceResponseSchema },
      errors: {},
      description: 'List the plugin marketplace catalog merged with live install state',
      tags: ['plugins'],
      operationId: 'listPluginMarketplace',
    },
    async (req, reply) => {
      const source = nonemptyMarketplaceSource(opts.marketplaceUrl());
      const fetchImpl = opts.fetchImpl ?? fetchWithTimeout;
      let read: { raw: string; location: MarketplaceLocation } | undefined;
      let marketplace: PluginMarketplace;
      if (source === undefined) {
        try {
          marketplace = (await readDefaultPluginCatalog()).marketplace;
        } catch (error) {
          reply.send(mapPluginError(error, req.id));
          return;
        }
      } else {
        try {
          read = await readPluginMarketplace({ source, workDir: process.cwd(), fetchImpl });
        } catch (error) {
          reply.send(errEnvelope(ErrorCode.INTERNAL_ERROR,
            `Plugin marketplace is unreachable: ${error instanceof Error ? error.message : String(error)}`, req.id));
          return;
        }
        try {
          marketplace = parsePluginMarketplace(read.raw, read.location);
        } catch (error) {
          reply.send(errEnvelope(ErrorCode.INTERNAL_ERROR,
            `Plugin marketplace returned an invalid catalog: ${error instanceof Error ? error.message : String(error)}`, req.id));
          return;
        }
        marketplace = await withLatestVersions(marketplace, fetchImpl);
      }
      const installed = await core.accessor.get(IPluginService).listPlugins();
      const byId = new Map(installed.map((p) => [p.id, p]));
      const localIcons = read === undefined ? new Map<string, string>() : await localOfficialIcons(marketplace, read.location);
      const entries: PluginMarketplaceEntryWire[] = [];
      for (const entry of marketplace.plugins) {
        const record = byId.get(entry.id);
        const installedInfo =
          record === undefined
            ? undefined
            : { enabled: record.globalEnabled, version: record.version };
        const updateAvailable =
          computeUpdateStatus(entry.version, record?.version, record !== undefined).kind ===
          'update';
        entries.push({
          id: entry.id,
          tier: entry.tier ?? 'third-party',
          displayName: entry.displayName,
          description: entry.description,
          homepage: entry.homepage,
          icon: entry.icon ?? localIcons.get(entry.id),
          keywords: entry.keywords === undefined ? undefined : [...entry.keywords],
          relevance: entry.relevance,
          version: entry.version,
          source: entry.source,
          installable: installableSource(entry),
          group: entry.group,
          category: entry.category,
          sha256: entry.sha256,
          engines: entry.engines,
          author: entry.author,
          license: entry.license,
          installed: installedInfo,
          updateAvailable: updateAvailable ? true : undefined,
          localizations: entry.localizations === undefined
            ? undefined
            : Object.fromEntries(
                Object.entries(entry.localizations).map(([locale, text]) => [locale, {
                  displayName: text.displayName,
                  description: text.description,
                  keywords: text.keywords === undefined ? undefined : [...text.keywords],
                }]),
              ),
        });
      }
      reply.send(okEnvelope({ configured: true, source: marketplace.source, entries }, req.id));
    },
  );
  mountRoute(app, marketplaceRoute);

  const recommendationsRoute = defineRoute(
    {
      method: 'POST', path: '/plugins/recommendations/match', body: pluginRelevanceSignalsSchema,
      success: { data: z.object({ entries: z.array(pluginMarketplaceEntrySchema) }) },
      errors: { [ErrorCode.VALIDATION_FAILED]: {} },
      description: 'Match local task signals only against official and curated catalog entries', tags: ['plugins'],
    },
    async (req, reply) => {
      try {
        const source = nonemptyMarketplaceSource(opts.marketplaceUrl());
        let catalog: PluginMarketplace;
        if (source === undefined) {
          catalog = (await readDefaultPluginCatalog()).marketplace;
        } else {
          const { raw, location } = await readPluginMarketplace({ source, workDir: process.cwd(), fetchImpl: opts.fetchImpl ?? fetchWithTimeout });
          catalog = parsePluginMarketplace(raw, location);
        }
        const installed = new Set((await core.accessor.get(IPluginService).listPlugins()).map((item) => item.id));
        const dismissed = new Set((await core.accessor.get(IAtomicDocumentStore).get<readonly string[]>('plugin-relevance', 'dismissed')) ?? []);
        const entries = relevantPlugins(catalog.plugins, req.body, installed, dismissed).map((item) => ({
          id: item.id, tier: item.tier!, displayName: item.displayName, description: item.description,
          homepage: item.homepage, icon: item.icon, keywords: item.keywords === undefined ? undefined : [...item.keywords],
          relevance: item.relevance, version: item.version, source: item.source, sha256: item.sha256,
        }));
        reply.send(okEnvelope({ entries }, req.id));
      } catch (error) { reply.send(mapPluginError(error, req.id)); }
    },
  );
  mountRoute(app, recommendationsRoute);

  const projectRecommendationsRoute = defineRoute(
    {
      method: 'GET', path: '/workspaces/{workspace_id}/plugin-recommendations',
      params: z.object({ workspace_id: z.string().min(1) }),
      success: { data: z.object({ trusted: z.boolean(), recommendations: z.array(z.object({ id: z.string(), source: z.string() })) }) },
      errors: { [ErrorCode.VALIDATION_FAILED]: {} },
      description: 'Read project plugin recommendations only after the workspace is trusted', tags: ['plugins'],
    },
    async (req, reply) => {
      const record = await core.accessor.get(IWorkspaceService).get(req.params.workspace_id);
      if (record === undefined) {
        reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, 'Workspace does not exist', req.id));
        return;
      }
      try {
        const workspace = await core.accessor.get(IWorkspaceInstanceManager)
          .getOrCreate({ workspaceId: record.id, root: record.root });
        if (!await workspace.program.trust.get()) {
          reply.send(okEnvelope({ trusted: false, recommendations: [] }, req.id));
          return;
        }
        let content;
        try {
          content = await workspace.program.fs.read({ path: '.kiki/plugins.json', offset: 0, length: 32_768, encoding: 'utf-8' });
        } catch (error) {
          if (isError2(error) && error.code === DomainErrorCodes.FS_PATH_NOT_FOUND) {
            reply.send(okEnvelope({ trusted: true, recommendations: [] }, req.id));
            return;
          }
          throw error;
        }
        if (content.truncated || content.encoding !== 'utf-8') throw new Error('Project plugin recommendation file exceeds 32 KiB or is not UTF-8');
        const parsed = z.object({ recommendations: z.array(z.object({ id: z.string().min(1).max(64), source: z.string().min(1).max(2048) }).strict()).max(50) }).strict()
          .parse(JSON.parse(content.content));
        reply.send(okEnvelope({ trusted: true, recommendations: parsed.recommendations }, req.id));
      } catch (error) { reply.send(mapPluginError(error, req.id)); }
    },
  );
  mountRoute(app, projectRecommendationsRoute);

  const listRoute = defineRoute(
    {
      method: 'GET',
      path: '/plugins',
      success: { data: listPluginsResponseSchema },
      errors: {},
      description: 'List installed plugins',
      tags: ['plugins'],
      operationId: 'listPlugins',
    },
    async (req, reply) => {
      const plugins = await core.accessor.get(IPluginService).listPlugins();
      reply.send(okEnvelope({ plugins }, req.id));
    },
  );
  mountRoute(app, listRoute);

  const modelCatalogRoute = defineRoute(
    {
      method: 'GET', path: '/plugins/models',
      success: { data: pluginModelCatalogSchema },
      errors: {}, description: 'List safe model and connection choices for plugins', tags: ['plugins'],
      operationId: 'listPluginModels',
    },
    async (req, reply) => {
      try {
        reply.send(okEnvelope(await pluginModelCatalog(core.accessor.get(IModelCatalog)), req.id));
      } catch (error) { reply.send(mapPluginError(error, req.id)); }
    },
  );
  mountRoute(app, modelCatalogRoute);

  const panelListRoute = defineRoute(
    {
      method: 'GET', path: '/plugins/panels', querystring: pluginContextQuery,
      success: { data: z.object({ panels: z.array(pluginPanelSummarySchema) }) },
      errors: { [ErrorCode.VALIDATION_FAILED]: {} }, description: 'List enabled sandboxed plugin panels', tags: ['plugins'],
    },
    async (req, reply) => {
      try {
        const plugins = core.accessor.get(IPluginService);
        const installed = (await plugins.listPlugins()).filter((item) => item.enabled && item.state === 'ok');
        const workspaceId = await pluginContextWorkspace(core, req.query);
        const usage = core.accessor.get(IPluginUsageService);
        const panels = (await Promise.all(installed.map(async (item) => {
          const info = await plugins.getPluginInfo({ id: item.id });
          const allowed = await usage.allows(workspaceId, info.id, req.query.session_id);
          return (info.manifest?.kiki?.panels ?? []).filter((panel) => panel.slot !== 'settings' && allowed).map((panel) => ({
            pluginId: info.id, id: panel.id, label: panel.label, slot: panel.slot,
          }));
        }))).flat();
        reply.send(okEnvelope({ panels }, req.id));
      } catch (error) { reply.send(mapPluginError(error, req.id)); }
    },
  );
  mountRoute(app, panelListRoute);

  const commandsRoute = defineRoute(
    {
      method: 'GET', path: '/plugins/commands', querystring: pluginContextQuery,
      success: { data: z.object({ commands: z.array(z.object({ pluginId: z.string(), name: z.string(), description: z.string(), prompt: z.string() })) }) },
      errors: { [ErrorCode.VALIDATION_FAILED]: {} }, description: 'List enabled plugin commands for the command palette', tags: ['plugins'],
    },
    async (req, reply) => {
      try {
        const workspaceId = await pluginContextWorkspace(core, req.query);
        const commands = (await core.accessor.get(IPluginService).listPluginCommands(workspaceId, req.query.session_id)).map(({ pluginId, name, description, body }) => ({
          pluginId, name, description, prompt: body,
        }));
        reply.send(okEnvelope({ commands }, req.id));
      } catch (error) { reply.send(mapPluginError(error, req.id)); }
    },
  );
  mountRoute(app, commandsRoute);

  const infoRoute = defineRoute(
    {
      method: 'GET',
      path: '/plugins/{plugin_id}',
      params: pluginInfoParamSchema,
      success: { data: pluginInfoSchema },
      errors: {
        [ErrorCode.PLUGIN_NOT_FOUND]: {},
      },
      description: 'Get one installed plugin including its manifest and MCP servers',
      tags: ['plugins'],
      operationId: 'getPlugin',
    },
    async (req, reply) => {
      try {
        const plugin = await core.accessor
          .get(IPluginService)
          .getPluginInfo({ id: req.params.plugin_id });
        reply.send(okEnvelope(plugin, req.id));
      } catch (error) {
        reply.send(mapPluginError(error, req.id));
      }
    },
  );
  mountRoute(app, infoRoute);

  const panelParams = z.object({ plugin_id: z.string().min(1), panel_id: z.string().min(1) });
  const panelDocRoute = defineRoute(
    {
      method: 'GET', path: '/plugins/{plugin_id}/panels/{panel_id}/document', params: panelParams, querystring: pluginContextQuery,
      success: { data: pluginPanelHostDocumentSchema }, errors: { [ErrorCode.PLUGIN_NOT_FOUND]: {}, [ErrorCode.VALIDATION_FAILED]: {} },
      description: 'Fetch an isolated document URL and HTML for an opaque-origin sandbox iframe', tags: ['plugins'],
    },
    async (req, reply) => {
      try {
        const access = core.accessor.get(IPluginHostService).panelAccess;
        for (;;) {
          const changing = access.pendingChange(req.params.plugin_id);
          if (changing) { await changing; continue; }
          const info = await core.accessor.get(IPluginService).getPluginInfo({ id: req.params.plugin_id });
          const panel = info.manifest?.kiki?.panels?.find((item) => item.id === req.params.panel_id);
          if (!info.enabled || info.state !== 'ok' || panel === undefined) {
            reply.send(errEnvelope(ErrorCode.PLUGIN_NOT_FOUND, 'Panel is not enabled', req.id));
            return;
          }
          const workspaceId = panel.slot === 'settings' ? undefined : await pluginContextWorkspace(core, req.query);
          if (panel.slot !== 'settings' && !await core.accessor.get(IPluginUsageService).allows(workspaceId, info.id, req.query.session_id)) {
            reply.send(errEnvelope(ErrorCode.PLUGIN_NOT_FOUND, 'Panel is not enabled in this workspace', req.id));
            return;
          }
          const html = await panelDocument(info.root, panel);
          const url = await opts.mintPanelDocument(html, req);
          if (access.pendingChange(info.id)) continue;
          const panel_ticket = workspaceId === undefined ? undefined : access.issue({
            pluginId: info.id, panelId: panel.id, workspaceId, sessionId: req.query.session_id, principal: panelPrincipal(req),
          });
          reply.header('cache-control', 'no-store').send(okEnvelope({ html, url, panel_ticket, sandbox: 'allow-scripts' as const }, req.id));
          return;
        }
      } catch (error) { reply.send(mapPluginError(error, req.id)); }
    },
  );
  mountRoute(app, panelDocRoute);

  const panelBridgeRoute = defineRoute(
    {
      method: 'POST', path: '/plugins/{plugin_id}/panels/{panel_id}/bridge', params: panelParams,
      body: pluginPanelHostRequestSchema, success: { data: pluginPanelBridgeResponseSchema },
      errors: { [ErrorCode.PLUGIN_NOT_FOUND]: {}, [ErrorCode.SESSION_NOT_FOUND]: {}, [ErrorCode.VALIDATION_FAILED]: {} },
      description: 'Relay only a current-session summary, plain-text message, or this plugin backend action', tags: ['plugins'],
    },
    (req, reply) => withReplyCloseSignal(reply, async (signal) => {
      let release: (() => void) | undefined;
      try {
        const info = await core.accessor.get(IPluginService).getPluginInfo({ id: req.params.plugin_id });
        const panel = info.manifest?.kiki?.panels?.find((item) => item.id === req.params.panel_id);
        if (!info.enabled || info.state !== 'ok' || panel === undefined) {
          reply.send(errEnvelope(ErrorCode.PLUGIN_NOT_FOUND, 'Panel is not enabled', req.id));
          return;
        }
        const sessionId = req.body.session_id;
        const liveSession = sessionId === undefined ? undefined : core.accessor.get(ISessionManager)?.get(sessionId);
        const indexedSession = sessionId === undefined || liveSession !== undefined
          ? undefined
          : await core.accessor.get(ISessionIndex).get(sessionId);
        if (panel.slot !== 'settings' && sessionId !== undefined && liveSession === undefined && indexedSession === undefined) {
          reply.send(errEnvelope(ErrorCode.SESSION_NOT_FOUND, 'Session not found', req.id));
          return;
        }
        if (panel.slot === 'settings' && (sessionId !== undefined || req.body.workspace_id !== undefined)) {
          reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, 'Settings panels cannot access a session or workspace', req.id));
          return;
        }
        const workspaceId = await pluginContextWorkspace(core, { session_id: sessionId, workspace_id: req.body.workspace_id });
        const hosts = core.accessor.get(IPluginHostService);
        const target = { pluginId: info.id, panelId: panel.id, principal: panelPrincipal(req), sessionId, workspaceId };
        const scope = hosts.panelAccess.acquire(target, req.body.panel_grant, signal);
        release = scope.release;
        if (panel.slot !== 'settings' && !await core.accessor.get(IPluginUsageService).allows(workspaceId, info.id, sessionId)) {
          reply.send(errEnvelope(ErrorCode.PLUGIN_NOT_FOUND, 'Panel is not enabled in this workspace', req.id));
          return;
        }
        scope.signal.throwIfAborted();
        if (req.body.method === 'plugin.call') {
          const result = await hosts.requestPanel(info.id, panel.id, req.body.action, req.body.args, scope.signal, scope);
          scope.signal.throwIfAborted();
          if (!reply.raw.destroyed) reply.send(okEnvelope({ result }, req.id));
          return;
        }
        if (req.body.method === 'plugin.settings.get') {
          reply.send(okEnvelope({ result: await core.accessor.get(IPluginSettingsService).inspect(info.id) }, req.id));
          return;
        }
        if (req.body.method === 'plugin.settings.patch') {
          reply.send(okEnvelope({ result: await core.accessor.get(IPluginSettingsService).update({ pluginId: info.id, values: req.body.values }) }, req.id));
          return;
        }
        if (req.body.method === 'plugin.models.list') {
          reply.send(okEnvelope({ result: await pluginModelCatalog(core.accessor.get(IModelCatalog)) }, req.id));
          return;
        }
        if (req.body.method === 'session.summary') {
          if (liveSession !== undefined) {
            const meta = await liveSession.accessor.get(ISessionMetadata).read();
            reply.send(okEnvelope({ result: {
              id: meta.id, title: meta.title, lastPrompt: meta.lastPrompt?.slice(0, 500),
              createdAt: meta.createdAt, updatedAt: Math.max(meta.updatedAt, meta.activityUpdatedAt ?? 0),
            } }, req.id));
            return;
          }
          const summary = indexedSession!;
          reply.send(okEnvelope({ result: {
            id: summary.id, title: summary.title, lastPrompt: summary.lastPrompt?.slice(0, 500),
            createdAt: summary.createdAt, updatedAt: summary.updatedAt,
          } }, req.id));
          return;
        }
        if (req.body.method === 'session.sendMessage') {
          const targetSessionId = liveSession !== undefined ? liveSession.id : indexedSession!.id;
          const response = await app.inject({
            method: 'POST', url: `/api/sessions/${encodeURIComponent(targetSessionId)}/prompts`,
            headers: {
              host: typeof req.headers['host'] === 'string' ? req.headers['host'] : '127.0.0.1',
              ...authenticatedForwardHeaders(req),
              'x-kiki-connection-grant': typeof req.headers['x-kiki-connection-grant'] === 'string' ? req.headers['x-kiki-connection-grant'] : '',
            },
            payload: { content: [{ type: 'text', text: req.body.text }] },
          });
          const result = response.json() as { code: number; data: unknown };
          if (result.code !== 0) { reply.send(result); return; }
          reply.send(okEnvelope({ result: result.data }, req.id));
          return;
        }
      } catch (error) {
        if (!reply.raw.destroyed) reply.send(mapPluginError(error, req.id));
      } finally { release?.(); }
    }, req),
  );
  mountRoute(app, panelBridgeRoute);

  const settingsGetRoute = defineRoute(
    {
      method: 'GET', path: '/plugins/{plugin_id}/settings', params: pluginInfoParamSchema,
      success: { data: pluginSettingsResponseSchema },
      errors: { [ErrorCode.PLUGIN_NOT_FOUND]: {} },
      description: 'Inspect own plugin settings without returning secret values',
      tags: ['plugins'], operationId: 'getPluginSettings',
    },
    async (req, reply) => {
      try {
        const view = await core.accessor.get(IPluginSettingsService).inspect(req.params.plugin_id);
        reply.send(okEnvelope(view, req.id));
      } catch (error) { reply.send(mapPluginError(error, req.id)); }
    },
  );
  mountRoute(app, settingsGetRoute);

  const settingsPatchRoute = defineRoute(
    {
      method: 'POST', path: '/plugins/{plugin_id}/settings', params: pluginInfoParamSchema,
      body: pluginSettingsPatchSchema, success: { data: pluginSettingsResponseSchema },
      errors: { [ErrorCode.VALIDATION_FAILED]: {}, [ErrorCode.PLUGIN_NOT_FOUND]: {} },
      description: 'Save plugin-owned settings; declared secret values stay in Kiki credentials',
      tags: ['plugins'], operationId: 'setPluginSettings',
    },
    async (req, reply) => {
      try {
        const view = await core.accessor.get(IPluginSettingsService).update({ pluginId: req.params.plugin_id, values: req.body.values });
        reply.send(okEnvelope(view, req.id));
      } catch (error) { reply.send(mapPluginError(error, req.id)); }
    },
  );
  mountRoute(app, settingsPatchRoute);

  const previewRoute = defineRoute(
    {
      method: 'POST',
      path: '/plugins:preview',
      body: pluginPreviewRequestSchema,
      success: { data: pluginInstallPlanSchema },
      errors: { [ErrorCode.VALIDATION_FAILED]: {}, [ErrorCode.FS_PATH_NOT_FOUND]: {} },
      description: 'Inspect contributions, permission changes, and content fingerprint before installation',
      tags: ['plugins'],
      operationId: 'previewPlugin',
    },
    async (req, reply) => {
      try {
        const plan = await withReplyCloseSignal(reply, (signal) => core.accessor.get(IPluginService).previewPlugin(req.body, signal), req);
        if (!reply.raw.destroyed) reply.send(okEnvelope(plan, req.id));
      } catch (error) {
        if (!reply.raw.destroyed) reply.send(mapPluginError(error, req.id));
      }
    },
  );
  mountRoute(app, previewRoute);

  const installRoute = defineRoute(
    {
      method: 'POST',
      path: '/plugins',
      body: installPluginRequestSchema,
      success: { data: pluginSummarySchema },
      errors: {
        [ErrorCode.VALIDATION_FAILED]: {},
        [ErrorCode.FS_PATH_NOT_FOUND]: {},
      },
      description: 'Install a plugin from a local path, zip URL, or GitHub repo',
      tags: ['plugins'],
      operationId: 'installPlugin',
    },
    async (req, reply) => {
      try {
        const plugin = await core.accessor.get(IPluginService).installPlugin(req.body);
        reply.send(okEnvelope(plugin, req.id));
      } catch (error) {
        reply.send(mapPluginError(error, req.id));
      }
    },
  );
  mountRoute(app, installRoute);

  const actionRoute = defineRoute(
    {
      method: 'POST',
      path: '/plugins/{tail}',
      params: pluginIdParamSchema,
      body: z.union([z.object({ deleteData: z.boolean().optional() }).strict(), z.object({ defaultEnabled: z.boolean() }).strict(), pluginPrerequisiteInstallSchema]).optional(),
      success: { data: z.object({ ok: z.literal(true) }) },
      errors: {
        [ErrorCode.VALIDATION_FAILED]: {},
        [ErrorCode.PLUGIN_NOT_FOUND]: {},
      },
      description: 'Enable, disable, remove, reload, roll back, or consent to install a plugin prerequisite',
      tags: ['plugins'],
      operationId: 'pluginAction',
    },
    async (req, reply) => {
      const parsed = parseActionSuffix({
        tail: req.params.tail,
        allowedActions: PLUGIN_ACTIONS,
        resourceLabel: 'plugin',
      });
      if (parsed.kind !== 'action') {
        const message =
          parsed.kind === 'invalid' ? parsed.reason : `unsupported action: ${req.params.tail}`;
        reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, message, req.id));
        return;
      }
      const plugins = core.accessor.get(IPluginService);
      try {
        switch (parsed.action) {
          case 'enable':
          case 'disable': {
            const defaultEnabled = req.body && 'defaultEnabled' in req.body ? req.body.defaultEnabled : undefined;
            await plugins.setPluginEnabled({ id: parsed.id, enabled: parsed.action === 'enable', defaultEnabled });
            break;
          }
          case 'remove':
            await plugins.removePlugin({ id: parsed.id, deleteData: req.body && 'deleteData' in req.body ? req.body.deleteData : undefined });
            break;
          case 'rollback':
            await plugins.rollbackPlugin({ id: parsed.id });
            break;
          case 'reload':
            await plugins.getPluginInfo({ id: parsed.id });
            await plugins.reloadPlugins();
            break;
          case 'install-prerequisite': {
            const consent = pluginPrerequisiteInstallSchema.safeParse(req.body);
            if (!consent.success) {
              reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, consent.error.message, req.id));
              return;
            }
            await core.accessor.get(IPluginHostService).installPrerequisite(parsed.id, consent.data.id, true);
            break;
          }
          case 'dismiss-recommendation':
            await core.accessor.get(IAtomicDocumentStore).update<readonly string[]>('plugin-relevance', 'dismissed',
              (current) => [...new Set([...(current ?? []), parsed.id])]);
            break;
        }
        reply.send(okEnvelope({ ok: true as const }, req.id));
      } catch (error) {
        reply.send(mapPluginError(error, req.id));
      }
    },
  );
  mountRoute(app, actionRoute);
}

const PLUGIN_ERROR_MAP: Readonly<Record<string, ErrorCode>> = {
  [PluginErrors.codes.PLUGIN_NOT_FOUND]: ErrorCode.PLUGIN_NOT_FOUND,
  [PluginErrors.codes.PLUGIN_LOAD_FAILED]: ErrorCode.VALIDATION_FAILED,
  [DomainErrorCodes.VALIDATION_FAILED]: ErrorCode.VALIDATION_FAILED,
  [DomainErrorCodes.REQUEST_INVALID]: ErrorCode.VALIDATION_FAILED,
  [DomainErrorCodes.FS_PATH_NOT_FOUND]: ErrorCode.FS_PATH_NOT_FOUND,
};

function mapPluginError(error: unknown, requestId: string) {
  const mapped = isError2(error) ? PLUGIN_ERROR_MAP[error.code] : undefined;
  if (mapped !== undefined && isError2(error)) {
    return errEnvelope(mapped, error.message, requestId, error.code === DomainErrorCodes.REQUEST_INVALID ? undefined : error.stack);
  }
  return errEnvelope(
    ErrorCode.INTERNAL_ERROR,
    error instanceof Error ? error.message : String(error),
    requestId,
    error instanceof Error ? error.stack : undefined,
  );
}

function installableSource(entry: PluginMarketplaceEntry): boolean {
  return isMarketplaceEntryInstallable(entry);
}

async function localOfficialIcons(
  marketplace: PluginMarketplace,
  location: MarketplaceLocation,
): Promise<ReadonlyMap<string, string>> {
  const icons = new Map<string, string>();
  if (location.kind !== 'local') return icons;
  await Promise.all(marketplace.plugins.map(async (entry) => {
    if (entry.tier !== 'official' || entry.icon !== undefined) return;
    if (!isAbsolute(entry.source) || !(await isDirectory(entry.source))) return;
    const parsed = await parseManifest(entry.source).catch(() => undefined);
    const icon = parsed?.manifest?.icon;
    if (icon !== undefined) icons.set(entry.id, icon);
  }));
  return icons;
}

async function isDirectory(target: string): Promise<boolean> {
  return (await stat(target).catch(() => undefined))?.isDirectory() === true;
}
