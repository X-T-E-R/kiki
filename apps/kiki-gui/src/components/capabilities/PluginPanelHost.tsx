/**
 * Plugin panel host — renders a plugin's panel HTML in a sandboxed iframe and
 * relays its requests to the REST bridge.
 *
 * Contract (plugin REST contract, "P2 panels"): a returned `url` is resolved
 * against the client base URL for `src`; without one, `html` is loaded as
 * `srcdoc`. `sandbox="allow-scripts"` exactly — never `allow-same-origin` — so the
 * frame has an opaque origin and cannot reach the parent DOM, cookies or the
 * bearer token. The host accepts a message only when it comes from this
 * iframe's window with origin `'null'`, and pins plugin/panel/session from
 * its own props: ids inside the payload are never trusted. Requests are
 * bounded (rate and size) and answered with `kind:'response'`.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { matchPath, useInRouterContext, useLocation } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';

import { pluginPanelTicketSchema, type PluginPanelHostRequest, type PluginUsageTarget } from '@kiki/protocol';
import { isDarkTheme, onThemeChange } from '../../lib/theme';
import { errorText } from '@kiki/session-core/i18n';
import { useHost } from '../../host';
import { openExternalUrl } from '../../host/external';
import { useI18n } from '../../i18n';
import { useConnection } from '../../state/connection';
import {
  bridgeBody,
  isPanelRequest,
  panelWebUrl,
  PANEL_CHANNEL as CHANNEL,
  PluginPanelStreamBridge,
  isPluginPanelStreamName,
} from './pluginPanelBridge';
import { scopeKey } from './pluginUsage';
import { ConfirmDialog } from '../ConfirmDialog';
import { pluginPrerequisites, type PluginPrerequisiteView } from '../../lib/pluginCatalog';
import { InlineError } from '../controls';
import { Spinner } from '../icons';
import { SECONDARY_BUTTON } from '../ui';
export { bridgeBody } from './pluginPanelBridge';

export const MAX_REQUESTS_PER_WINDOW = 150;
const RATE_WINDOW_MS = 10_000;
const PANEL_DOCUMENT_STALE_TIME_MS = 5 * 60_000;
const PANEL_GRANT_SAFE_REUSE_MS = 8 * 60_000;

interface PinnedPanelDocument {
  readonly identity: string;
  readonly sourceDoc: { readonly html: string; readonly url?: string };
  readonly html: string;
  readonly url?: string;
  readonly needsFreshGrant: boolean;
  readonly ticket?: string;
}

interface PanelProps {
  readonly pluginId: string;
  readonly panelId: string;
  readonly label?: string;
  /** Alias for `label` used by workspace tab hosts. */
  readonly title?: string;
  /** The session the panel acts on; absent → the panel runs without one. */
  readonly sessionId?: string;
  /** Optional workspace id shortcut when `target` is not explicitly provided. */
  readonly workspaceId?: string;
  /**
   * The scope the document is served for. A workspace panel is served only for
   * the target that asked for it, so the key carries it and switching scope
   * cannot reuse the other scope's document — which would leave an executable
   * panel behind after it is closed.
   */
  readonly target?: PluginUsageTarget;
  /** `'card'` preserves `/capabilities` drawer sizing; `'workspace'` fills 100% inside `PreviewWorkspace`. */
  readonly variant?: 'card' | 'workspace';
  /** Whether the hosting tab/workspace is currently visible to the user. */
  readonly visible?: boolean;
  readonly className?: string;
}

export function PluginPanelHost(props: PanelProps) {
  return useInRouterContext() ? <RoutedPanel {...props} /> : <PanelSurface {...props} />;
}

function RoutedPanel(props: PanelProps) {
  const { pathname } = useLocation();
  const agent = matchPath('/s/:id/agent/:agentId', pathname) ?? matchPath('/p/:connectionId/s/:id/agent/:agentId', pathname)
    ?? matchPath('/h/:homeId/s/:id/agent/:agentId', pathname);
  return <PanelSurface key={agent?.params.agentId ?? 'main'} {...props} />;
}

function PanelSurface({ pluginId, panelId, label, title, sessionId, workspaceId, target,
  variant = 'card', visible = true, className }: PanelProps) {
  const { client, scopeId, meta } = useConnection();
  const host = useHost();
  const { t, locale } = useI18n();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const loadedFrame = useRef<HTMLIFrameElement>(null);
  const recent = useRef<number[]>([]);
  const pinnedRef = useRef<PinnedPanelDocument | null>(null);
  const lastObservedRef = useRef<{
    readonly identity: string;
    readonly doc: { readonly html: string; readonly url?: string };
  } | null>(null);
  const [loadSeq, setLoadSeq] = useState(0);
  const [installItem, setInstallItem] = useState<PluginPrerequisiteView | null>(null);
  const answerInstall = useRef<((approved: boolean) => void) | null>(null);
  const effectiveLabel = label ?? title ?? panelId;
  const effectiveTarget: PluginUsageTarget | undefined = target ?? (sessionId ? { session_id: sessionId } : workspaceId ? { workspace_id: workspaceId } : undefined);
  const streamSessionId = effectiveTarget && 'session_id' in effectiveTarget ? effectiveTarget.session_id : undefined;
  const streamWorkspaceId = target === undefined ? workspaceId || undefined : 'workspace_id' in target ? target.workspace_id : undefined;
  const stableTargetKey = scopeKey(effectiveTarget);
  const serverId = meta?.server_id ?? '';
  const baseOrigin = client.baseUrl || (typeof window !== 'undefined' ? window.location.origin : '');
  const documentIdentity = `${scopeId}\0${serverId}\0${baseOrigin}\0${pluginId}\0${panelId}\0${stableTargetKey}\0${streamWorkspaceId ?? ''}`;
  const [settledIdentity, setSettledIdentity] = useState(documentIdentity);
  useEffect(() => { setSettledIdentity(documentIdentity); }, [documentIdentity]);
  const resident = settledIdentity === documentIdentity && (visible || pinnedRef.current?.identity === documentIdentity);
  const [mountFailure, setMountFailure] = useState<{ ticket: string; error: Error }>();
  const resolvedClassName =
    className ??
    (variant === 'workspace'
      ? 'h-full min-h-0 min-w-0 w-full flex-1'
      : 'h-full min-h-[420px] min-w-0 w-full flex-1');
  const documentQuery = useQuery({
    queryKey: ['plugin-panel-document', pluginId, panelId, stableTargetKey, scopeId, serverId, baseOrigin],
    queryFn: () => client.getPluginPanelDocument(pluginId, panelId, effectiveTarget),
    enabled: resident,
    staleTime: PANEL_DOCUMENT_STALE_TIME_MS,
    gcTime: PANEL_GRANT_SAFE_REUSE_MS,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const post = useCallback((message: unknown, transfer?: Transferable[]) => {
    const target = frameRef.current?.contentWindow;
    if (target === null || target === undefined) return false;
    if (transfer === undefined) target.postMessage(message, '*');
    else target.postMessage(message, '*', transfer);
    return true;
  }, []);
  const streamBridgeRef = useRef<PluginPanelStreamBridge | null>(null);
  streamBridgeRef.current ??= new PluginPanelStreamBridge();
  const streamScopeRef = useRef<{ identity: string; document: object | undefined; version: number }>({
    identity: documentIdentity,
    document: undefined,
    version: 0,
  });
  if (streamScopeRef.current.identity !== documentIdentity) {
    streamScopeRef.current = { ...streamScopeRef.current, identity: documentIdentity, version: streamScopeRef.current.version + 1 };
  }

  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const lastVisibilityRef = useRef<{ readonly loadSeq: number; readonly visible: boolean } | null>(null);

  const dark = useSyncExternalStore(onThemeChange, isDarkTheme, isDarkTheme);
  const initialized = useRef(0);
  useEffect(() => {
    if (loadSeq === 0 || loadedFrame.current !== frameRef.current) return;
    const presentation = { theme: dark ? 'dark' : 'light', locale };
    if (initialized.current === loadSeq) post({ channel: CHANNEL, kind: 'presentation', presentation });
    else {
      initialized.current = loadSeq;
      post({ channel: CHANNEL, kind: 'init', sessionId: streamSessionId ?? null, visible: visibleRef.current, presentation });
    }
  }, [loadSeq, streamSessionId, post, dark, locale]);

  // Notify an already-loaded panel whenever host tab/workspace visibility changes.
  useEffect(() => {
    if (loadSeq === 0 || loadedFrame.current !== frameRef.current) return;
    const previous = lastVisibilityRef.current;
    if (previous !== null && previous.loadSeq === loadSeq && previous.visible === visible) return;
    const hadSameLoad = previous !== null && previous.loadSeq === loadSeq;
    lastVisibilityRef.current = { loadSeq, visible };
    if (!hadSameLoad) return;
    post({ channel: CHANNEL, kind: 'visibility', visible });
  }, [loadSeq, visible, post]);

  useEffect(() => {
    const handleMessage = async (event: MessageEvent) => {
      const frame = frameRef.current;
      if (frame === null || event.source !== frame.contentWindow || event.origin !== 'null') return;
      if (!isPanelRequest(event.data)) return;
      const request = event.data;
      const frameWindow = frame.contentWindow;
      const scope = streamScopeRef.current;
      const isCurrent = () => frameRef.current === frame && frame.contentWindow === frameWindow
        && streamScopeRef.current === scope;
      const respond = (ok: boolean, payload: { result?: unknown; error?: string }) => {
        if (!isCurrent()) return;
        post({ channel: CHANNEL, kind: 'response', id: request.id, ok, ...payload });
      };
      const now = Date.now();
      recent.current = recent.current.filter((stamp) => now - stamp < RATE_WINDOW_MS);
      if (recent.current.length >= MAX_REQUESTS_PER_WINDOW) {
        respond(false, { error: 'rate limited' });
        return;
      }
      recent.current.push(now);
      let grant: string | undefined;
      try { grant = await streamBridgeRef.current!.authorization(); }
      catch (error) { respond(false, { error: errorText(locale, error) }); return; }
      if (!isCurrent()) return;
      if (request.method === 'plugin.openStream') {
        if (!isPluginPanelStreamName(request.stream)) {
          respond(false, { error: 'invalid stream' });
          return;
        }
        void streamBridgeRef.current!.open({
          client,
          pluginId,
          panelId,
          request,
          context: { session_id: streamSessionId, workspace_id: streamWorkspaceId, panel_grant: grant },
          isCurrent,
          respond: (message, transfer) => isCurrent() && post(message, transfer),
        }).catch((error: unknown) => respond(false, { error: errorText(locale, error) }));
        return;
      }
      if (request.method === 'plugin.openExternal') {
        try {
          void openExternalUrl(host, panelWebUrl(request.url), t('common.popupBlocked'))
            .then(() => respond(true, { result: true }))
            .catch((error: unknown) => respond(false, { error: errorText(locale, error) }));
        } catch (error) { respond(false, { error: errorText(locale, error) }); }
        return;
      }
      if (request.method === 'plugin.installPrerequisite') {
        const id = request.prerequisiteId;
        if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) {
          respond(false, { error: 'Invalid prerequisite' });
          return;
        }
        void client.getPlugin(pluginId).then((info) => {
          if (!isCurrent()) return;
          const item = pluginPrerequisites(info, info.manifest).find((p) => p.id === id && p.kind === 'executable');
          if (item === undefined || answerInstall.current !== null) {
            respond(false, { error: item === undefined ? 'Unknown prerequisite' : 'Installation confirmation pending' });
            return;
          }
          answerInstall.current = (approved) => {
            answerInstall.current = null;
            setInstallItem(null);
            if (!isCurrent()) return;
            if (!approved) { respond(false, { error: 'Installation cancelled' }); return; }
            void client.installPluginPrerequisite(pluginId, id)
              .then((result) => respond(true, { result }))
              .catch((error: unknown) => respond(false, { error: errorText(locale, error) }));
          };
          setInstallItem(item);
        }).catch((error: unknown) => respond(false, { error: errorText(locale, error) }));
        return;
      }
      const body = bridgeBody(request, streamSessionId);
      if (typeof body === 'string') {
        respond(false, { error: body });
        return;
      }
      const input: PluginPanelHostRequest = grant === undefined && body.method !== 'plugin.call' ? body
        : { panel_grant: grant, workspace_id: streamWorkspaceId, session_id: streamSessionId, ...body };
      client.callPluginPanelBridge(pluginId, panelId, input)
        .then((response) => { respond(true, { result: response.result }); })
        .catch((error: unknown) => { respond(false, { error: errorText(locale, error) }); });
    };
    const onMessage = (event: MessageEvent) => { void handleMessage(event); };
    window.addEventListener('message', onMessage);
    return () => { window.removeEventListener('message', onMessage); };
  }, [client, host, pluginId, panelId, locale, post, t, streamSessionId, streamWorkspaceId]);

  const panelDocument = documentQuery.isError || !resident ? undefined : documentQuery.data;
  if (panelDocument === undefined) pinnedRef.current = null;
  if (panelDocument !== undefined) {
    if (lastObservedRef.current?.doc !== panelDocument) {
      lastObservedRef.current = { identity: documentIdentity, doc: panelDocument };
    }
    const freshMintedAt = documentQuery.dataUpdatedAt || Date.now();
    const currentPinned = pinnedRef.current;
    const identityChanged = currentPinned !== null && currentPinned.identity !== documentIdentity;
    const staleFromPreviousIdentity = lastObservedRef.current.identity !== documentIdentity;
    if (
      currentPinned === null ||
      identityChanged ||
      currentPinned.html !== panelDocument.html ||
      (mountFailure !== undefined && mountFailure.ticket === currentPinned.ticket && currentPinned.sourceDoc !== panelDocument) ||
      (currentPinned.url === undefined) !== (panelDocument.url === undefined) ||
      (currentPinned.needsFreshGrant && !staleFromPreviousIdentity && panelDocument !== currentPinned.sourceDoc)
    ) {
      pinnedRef.current = {
        identity: documentIdentity,
        sourceDoc: panelDocument,
        ticket: pluginPanelTicketSchema.parse(panelDocument).panel_ticket,
        html: panelDocument.html,
        url: panelDocument.url,
        needsFreshGrant:
          staleFromPreviousIdentity ||
          (panelDocument.url !== undefined && Date.now() - freshMintedAt >= PANEL_GRANT_SAFE_REUSE_MS),
      };
    }
  }
  const failed = mountFailure !== undefined && mountFailure.ticket === pinnedRef.current?.ticket;
  const activeDocument =
    !failed && pinnedRef.current !== null && pinnedRef.current.identity === documentIdentity
      ? pinnedRef.current
      : undefined;
  if (streamScopeRef.current.document !== activeDocument) {
    streamScopeRef.current = {
      ...streamScopeRef.current,
      document: activeDocument,
      version: streamScopeRef.current.version + 1,
    };
  }
  const { refetch } = documentQuery;
  const mount = useCallback(() => {
    const ticket = activeDocument?.ticket;
    if (!ticket || client.isBrokeredRemote) return;
    const scope = streamScopeRef.current;
    streamBridgeRef.current!.mount(client, pluginId, panelId, ticket,
      { session_id: streamSessionId, workspace_id: streamWorkspaceId }, error => {
        if (scope !== streamScopeRef.current) return;
        streamScopeRef.current = { ...scope, version: scope.version + 1 };
        frameRef.current = null;
        streamBridgeRef.current?.closeAll();
        setMountFailure({ ticket, error });
        if (error.message === 'Panel mount revoked') void refetch();
      });
  }, [activeDocument, client, panelId, pluginId, refetch, streamSessionId, streamWorkspaceId]);
  useLayoutEffect(() => {
    mount();
    const scope = { ...streamScopeRef.current };
    return () => {
      if (streamScopeRef.current.identity === scope.identity && streamScopeRef.current.document === scope.document
        && streamScopeRef.current.version === scope.version) {
        streamScopeRef.current = { ...scope, version: scope.version + 1 };
      }
      answerInstall.current?.(false);
      streamBridgeRef.current?.closeAll();
    };
  }, [documentIdentity, activeDocument, mount]);

  if (activeDocument === undefined) {
    if (documentQuery.isPending) {
      return (
        <div className={variant === 'workspace' ? 'flex min-h-0 flex-1 items-start p-4' : 'p-4'}>
          <p className="flex items-center gap-2 text-[13px] text-ink-faint" role="status">
            <Spinner label={t('cap.loading')} />{t('cap.panel.loading')}
          </p>
        </div>
      );
    }
    if (documentQuery.isError || failed) {
      return (
        <div className={`space-y-2 p-4 ${variant === 'workspace' ? 'min-h-0 flex-1' : ''}`} data-plugin-panel-error>
          <InlineError error={documentQuery.error ?? mountFailure?.error} />
          <button type="button" className={SECONDARY_BUTTON} onClick={() => { void documentQuery.refetch(); }}>{t('common.retry')}</button>
        </div>
      );
    }
    return null;
  }
  return (
    <>
      <iframe
        key={documentIdentity}
        ref={frameRef}
        title={effectiveLabel}
        src={activeDocument.url === undefined ? undefined : new URL(activeDocument.url, new URL(client.baseUrl || '/', window.location.href)).toString()}
        srcDoc={activeDocument.url === undefined ? activeDocument.html : undefined}
        sandbox="allow-scripts"
        allow="fullscreen"
        allowFullScreen
        referrerPolicy="no-referrer"
        onLoad={event => {
          if (event.currentTarget !== frameRef.current) return;
          recent.current = [];
          if (!activeDocument.ticket || loadedFrame.current === event.currentTarget) {
            streamScopeRef.current = { ...streamScopeRef.current, version: streamScopeRef.current.version + 1 };
            streamBridgeRef.current?.closeAll();
            mount();
            answerInstall.current?.(false);
          }
          loadedFrame.current = event.currentTarget;
          setLoadSeq((seq) => seq + 1);
        }}
        data-plugin-panel={`${pluginId}:${panelId}`}
        data-plugin-panel-variant={variant}
        style={{ colorScheme: 'light' }}
        className={`${resolvedClassName} block border-0 bg-white`}
      />
      {installItem !== null && (
        <ConfirmDialog open stacked tone="default" overlayId="confirm-plugin-prerequisite"
          title={t('cap.prereq.title', { id: installItem.id })}
          body={`${pluginId}: ${t('cap.prereq.body', { id: installItem.id, version: installItem.version ?? '' })}`}
          confirmLabel={t('cap.prereq.action', { id: installItem.id })}
          onCancel={() => answerInstall.current?.(false)}
          onConfirm={() => answerInstall.current?.(true)}
        />
      )}
    </>
  );
}
