import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  classifyRelayInput,
  generateRelayDeployRecipe,
  relayPolicyPatchInputSchema,
  relayStatusSchema,
  type RelayDeployRecipeTarget,
  type RelayNodeLiveStatus,
  type RelayPolicyPatchInput,
  type RelayStatus,
} from '@kiki/protocol';
import { errorText, type I18nKey } from '@kiki/session-core/i18n';
import { createRelayConnection, type RelayConnection } from '@kiki/session-core/settings';

import { useI18n } from '../../i18n';
import type { KikiClient } from '../../lib/client';
import { copyTextToClipboard } from '../../lib/clipboard';
import { shouldAcceptRelayStatusRevision } from '../../lib/remoteConnections';
import { FeedbackLine, Hint, Toggle, type Feedback } from '../controls';
import { Icon } from '../icons';
import { SECONDARY_BUTTON } from '../ui';
import { SettingField, SettingsBox } from './fields';
import { SectionCard } from './SectionCard';

const ROW_ACTION =
  'inline-flex h-7 items-center gap-1 rounded-md px-2 text-[12px] font-normal text-ink-soft transition-colors hover:bg-ink/[0.05] hover:text-ink focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none disabled:cursor-not-allowed disabled:text-ink-faint disabled:hover:bg-transparent pointer-coarse:h-10';

const COMPACT_PILL_BUTTON =
  'inline-flex h-7 items-center gap-1 rounded-md border px-2 text-[11.5px] leading-4 font-normal transition-colors focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-45 pointer-coarse:h-10';

const ICON_BUTTON =
  'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-ink/[0.05] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:h-10 pointer-coarse:w-10';

const EMPTY_RELAY_STATUS: RelayStatus = {
  schemaVersion: 1,
  inboundEnabled: true,
  standbyNodeIds: [],
  nodes: [],
  subscriptions: [],
};

const DEPLOY_TARGETS: readonly {
  readonly id: RelayDeployRecipeTarget;
  readonly labelKey: I18nKey;
}[] = [
  { id: 'systemd-bbr', labelKey: 'st.conn.relay.deployTarget.systemdBbr' },
  { id: 'docker', labelKey: 'st.conn.relay.deployTarget.docker' },
  { id: 'railway', labelKey: 'st.conn.relay.deployTarget.railway' },
  { id: 'caddy', labelKey: 'st.conn.relay.deployTarget.caddy' },
  { id: 'nginx', labelKey: 'st.conn.relay.deployTarget.nginx' },
  { id: 'openresty', labelKey: 'st.conn.relay.deployTarget.openresty' },
  { id: 'cloudflare', labelKey: 'st.conn.relay.deployTarget.cloudflare' },
];

function nodeLabel(node: RelayNodeLiveStatus): string {
  if (node.label.trim() !== '') return node.label.trim();
  try {
    return new URL(node.url).host;
  } catch {
    return node.url;
  }
}

function statusDotClass(node: RelayNodeLiveStatus): string {
  if (node.connected) return 'bg-success';
  if (node.slot === 'connecting') return 'bg-amber-rule';
  if (node.slot === 'error') return 'bg-danger';
  if (node.slot === 'offline') return 'border border-ink-faint/70 bg-transparent';
  return 'bg-ink-faint/55';
}

function slotBadgeClass(node: RelayNodeLiveStatus): string {
  if (node.slot === 'home') {
    return 'border-selected-ink/35 bg-selected/70 text-selected-ink font-bold';
  }
  if (node.slot === 'error') {
    return 'border-danger/35 bg-danger/10 text-danger';
  }
  if (node.slot === 'connecting') {
    return 'border-amber-rule/45 bg-amber-card text-amber-ink';
  }
  if (node.slot === 'offline') {
    return 'border-hairline bg-ink/[0.04] text-ink-soft';
  }
  if (node.slot === 'disabled') {
    return 'border-hairline bg-transparent text-ink-faint';
  }
  return 'border-hairline bg-ink/[0.04] text-ink-soft';
}

function parsePublicEndpoint(raw: string): { readonly publicHost: string; readonly basePath: string } {
  const trimmed = raw.trim();
  if (trimmed === '') return { publicHost: 'relay.example.com', basePath: '/kiki-relay' };
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `wss://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    const basePath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
    return { publicHost: parsed.hostname || 'relay.example.com', basePath };
  } catch {
    return { publicHost: 'relay.example.com', basePath: '/kiki-relay' };
  }
}

function formatProbeAgeText(
  ageMs: number | undefined,
  t: ReturnType<typeof useI18n>['t'],
): string | undefined {
  if (typeof ageMs !== 'number' || !Number.isFinite(ageMs) || ageMs < 0) return undefined;
  const sec = Math.floor(ageMs / 1000);
  if (sec < 3) return t('st.conn.relay.probeAgeJustNow');
  if (sec < 60) return t('st.conn.relay.probeAgeSec', { s: sec });
  return t('st.conn.relay.probeAgeMin', { m: Math.floor(sec / 60) });
}

function formatNodeRtt(node: RelayNodeLiveStatus, t: ReturnType<typeof useI18n>['t']): string {
  const rtt = node.rttMs;
  if (typeof rtt !== 'number' || !Number.isFinite(rtt) || rtt < 0) {
    return t('st.conn.relay.unknownRtt');
  }
  if (rtt === 0 && !node.connected && node.probeAgeMs === undefined) {
    return t('st.conn.relay.unknownRtt');
  }
  return t('st.conn.relay.rttMs', { ms: Math.round(rtt) });
}

interface NodeCapabilityChip {
  readonly key: string;
  readonly label: string;
  readonly tone: 'neutral' | 'success' | 'selected';
  readonly title?: string;
}

function buildCapabilityChips(
  node: RelayNodeLiveStatus,
  t: ReturnType<typeof useI18n>['t'],
): NodeCapabilityChip[] {
  const chips: NodeCapabilityChip[] = [];
  const caps = node.capabilities;
  const carriers = caps?.carriers;
  if (carriers !== undefined && carriers.length > 0) {
    for (const carrier of carriers) {
      chips.push({
        key: `carrier-${carrier}`,
        label: carrier.toUpperCase(),
        tone: 'neutral',
      });
    }
  } else if (/^wss?:/i.test(node.url.trim())) {
    chips.push({ key: 'carrier-wss', label: 'WSS', tone: 'neutral' });
  }
  if (caps?.stunPort !== undefined && caps.stunPort > 0) {
    chips.push({
      key: 'stun',
      label: 'STUN',
      tone: 'neutral',
      title: `UDP :${caps.stunPort}`,
    });
  }
  if (caps?.bbr === 'active') {
    chips.push({
      key: 'bbr',
      label: 'BBR',
      tone: 'success',
    });
  }
  if (caps?.transitPeers !== undefined && caps.transitPeers.length > 0) {
    chips.push({
      key: 'transit',
      label: t('st.conn.relay.capTransit'),
      tone: 'selected',
      title: caps.transitPeers.join(', '),
    });
  }
  return chips;
}

export function RelayConnectionCard({ targetClient }: { readonly targetClient: KikiClient | null }) {
  const { t, locale } = useI18n();
  const localeRef = useRef(locale);
  localeRef.current = locale;

  const [status, setStatus] = useState<RelayStatus | null>(null);
  const statusRef = useRef<RelayStatus | null>(null);
  const [pluginConn, setPluginConn] = useState<RelayConnection | null>(null);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Feedback>(null);

  const [quickInput, setQuickInput] = useState('');
  const [deployUrl, setDeployUrl] = useState('wss://relay.example.com/kiki-relay');
  const [deployPort, setDeployPort] = useState('9440');
  const [deployStunPort, setDeployStunPort] = useState('3478');
  const [deployRegion, setDeployRegion] = useState('SG');
  const [deployNodeId, setDeployNodeId] = useState('sg-1');
  const [deployTarget, setDeployTarget] = useState<RelayDeployRecipeTarget>('systemd-bbr');

  const hasNativeRest =
    typeof targetClient?.getRelayStatus === 'function' ||
    typeof targetClient?.requestApiJson === 'function';

  const commitStatus = useCallback((next: RelayStatus | null) => {
    if (next === null) {
      statusRef.current = null;
      setStatus(null);
      return;
    }
    if (!shouldAcceptRelayStatusRevision(statusRef.current, next)) {
      return;
    }
    statusRef.current = next;
    setStatus(next);
  }, []);

  useEffect(() => {
    if (targetClient === null || hasNativeRest) {
      setPluginConn(null);
      return;
    }
    if (targetClient.klient?.global?.plugins === undefined || targetClient.klient?.rest?.plugins === undefined) {
      setPluginConn(null);
      return;
    }
    try {
      setPluginConn(createRelayConnection(targetClient.klient));
    } catch {
      setPluginConn(null);
    }
  }, [targetClient, hasNativeRest]);

  const loadStatus = useCallback(async () => {
    if (targetClient === null) {
      commitStatus(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setReadError(null);
    try {
      if (typeof targetClient.getRelayStatus === 'function') {
        const next = await targetClient.getRelayStatus();
        commitStatus(next);
      } else if (typeof targetClient.requestApiJson === 'function') {
        const raw = await targetClient.requestApiJson<unknown>('GET', '/remote-connections/relays');
        commitStatus(relayStatusSchema.parse(raw));
      } else if (pluginConn !== null) {
        const snap = await pluginConn.read();
        commitStatus(snap.state === 'available' ? snap.status : EMPTY_RELAY_STATUS);
      } else {
        commitStatus(EMPTY_RELAY_STATUS);
      }
    } catch (error) {
      setReadError(errorText(localeRef.current, error));
    } finally {
      setLoading(false);
    }
  }, [targetClient, pluginConn, commitStatus]);

  useEffect(() => {
    statusRef.current = null;
    setStatus(null);
    void loadStatus();
  }, [loadStatus]);

  const applyRelayRequest = async (
    busyKey: string,
    run: () => Promise<RelayStatus>,
    successText?: string,
  ): Promise<boolean> => {
    setBusy(busyKey);
    setFeedback(null);
    try {
      const next = await run();
      commitStatus(next);
      setReadError(null);
      if (successText !== undefined) {
        setFeedback({ tone: 'success', text: successText });
      }
      return true;
    } catch (error) {
      setFeedback({ tone: 'error', text: errorText(localeRef.current, error) });
      return false;
    } finally {
      setBusy(null);
    }
  };

  const runPolicyPatch = async (
    busyKey: string,
    patch: RelayPolicyPatchInput,
    successText?: string,
  ) => {
    if (targetClient === null) return;
    await applyRelayRequest(
      busyKey,
      async () => {
        if (typeof targetClient.updateRelayPolicy === 'function') {
          return targetClient.updateRelayPolicy(patch);
        }
        if (typeof targetClient.requestApiJson === 'function') {
          const body = relayPolicyPatchInputSchema.parse(patch);
          const raw = await targetClient.requestApiJson<unknown>(
            'PATCH',
            '/remote-connections/relays/policy',
            { body },
          );
          return relayStatusSchema.parse(raw);
        }
        return statusRef.current ?? EMPTY_RELAY_STATUS;
      },
      successText,
    );
  };

  const handleQuickAdd = async (event?: React.FormEvent) => {
    event?.preventDefault();
    if (targetClient === null) return;
    const raw = quickInput.trim();
    const classified = classifyRelayInput(raw);
    if (classified.kind === 'invalid') {
      setFeedback({ tone: 'error', text: t('st.conn.relay.inputInvalid') });
      return;
    }
    if (classified.kind === 'subscription-url') {
      const ok = await applyRelayRequest(
        'add',
        async () => {
          if (typeof targetClient.requestApiJson === 'function') {
            const res = await targetClient.requestApiJson<unknown>('POST', '/remote-connections/relays/subscriptions', {
              body: { url: classified.url },
            });
            return relayStatusSchema.parse(res);
          }
          if (pluginConn !== null) return pluginConn.addSubscription({ url: classified.url });
          return EMPTY_RELAY_STATUS;
        },
        t('st.conn.relay.addedSubscription'),
      );
      if (ok) setQuickInput('');
      return;
    }

    const nodeBody = classified.kind === 'share-uri' ? { uri: raw } : { url: classified.url };
    const ok = await applyRelayRequest(
      'add',
      async () => {
        if (typeof targetClient.requestApiJson === 'function') {
          const res = await targetClient.requestApiJson<unknown>('POST', '/remote-connections/relays/nodes', {
            body: nodeBody,
          });
          return relayStatusSchema.parse(res);
        }
        if (pluginConn !== null) return pluginConn.addNode(nodeBody);
        return EMPTY_RELAY_STATUS;
      },
      t('st.conn.relay.addedNode'),
    );
    if (ok) setQuickInput('');
  };

  const handleReprobe = async () => {
    if (targetClient === null) return;
    await applyRelayRequest(
      'probe',
      async () => {
        if (typeof targetClient.reprobeRelays === 'function') {
          return targetClient.reprobeRelays();
        }
        if (typeof targetClient.requestApiJson === 'function') {
          const raw = await targetClient.requestApiJson<unknown>('POST', '/remote-connections/relays/reprobe', {
            body: {},
          });
          return relayStatusSchema.parse(raw);
        }
        if (pluginConn !== null) {
          const enabledNodes = (statusRef.current?.nodes ?? []).filter((node) => node.enabled);
          await Promise.allSettled(enabledNodes.map((node) => pluginConn.probe(node.url)));
          return pluginConn.status();
        }
        return statusRef.current ?? EMPTY_RELAY_STATUS;
      },
      t('st.conn.relay.probed'),
    );
  };

  const handleReconnectNode = async (node: RelayNodeLiveStatus) => {
    if (targetClient === null) return;
    await applyRelayRequest(
      `reconnect-${node.id}`,
      async () => {
        if (typeof targetClient.reconnectRelayNode === 'function') {
          return targetClient.reconnectRelayNode(node.id);
        }
        if (typeof targetClient.requestApiJson === 'function') {
          const raw = await targetClient.requestApiJson<unknown>(
            'POST',
            `/remote-connections/relays/nodes/${encodeURIComponent(node.id)}/reconnect`,
            { body: {} },
          );
          return relayStatusSchema.parse(raw);
        }
        return statusRef.current ?? EMPTY_RELAY_STATUS;
      },
      t('st.conn.relay.reconnected', { label: nodeLabel(node) }),
    );
  };

  const handleToggleLockNode = async (node: RelayNodeLiveStatus) => {
    const currentlyLocked = status?.policy?.preferredNodeId === node.id;
    await runPolicyPatch(
      `lock-${node.id}`,
      { preferredNodeId: currentlyLocked ? null : node.id },
      currentlyLocked
        ? t('st.conn.relay.autoRouteDone')
        : t('st.conn.relay.lockedDone', { label: nodeLabel(node) }),
    );
  };

  const handleAutoRoute = async () => {
    if (!status?.policy?.preferredNodeId) return;
    await runPolicyPatch(
      'auto-route',
      { preferredNodeId: null },
      t('st.conn.relay.autoRouteDone'),
    );
  };

  const handleToggleNodeEnabled = async (node: RelayNodeLiveStatus) => {
    if (targetClient === null) return;
    await applyRelayRequest(`toggle-${node.id}`, async () => {
      if (typeof targetClient.requestApiJson === 'function') {
        const res = await targetClient.requestApiJson<unknown>(
          'PATCH',
          `/remote-connections/relays/nodes/${encodeURIComponent(node.id)}`,
          { body: { enabled: !node.enabled } },
        );
        return relayStatusSchema.parse(res);
      }
      if (pluginConn !== null) return pluginConn.updateNode(node.id, { enabled: !node.enabled });
      return statusRef.current ?? EMPTY_RELAY_STATUS;
    });
  };

  const handleToggleNodeRole = async (node: RelayNodeLiveStatus) => {
    if (targetClient === null) return;
    const nextRole = node.role === 'backup-only' ? 'auto' : 'backup-only';
    await applyRelayRequest(`role-${node.id}`, async () => {
      if (typeof targetClient.requestApiJson === 'function') {
        const res = await targetClient.requestApiJson<unknown>(
          'PATCH',
          `/remote-connections/relays/nodes/${encodeURIComponent(node.id)}`,
          { body: { role: nextRole } },
        );
        return relayStatusSchema.parse(res);
      }
      if (pluginConn !== null) return pluginConn.updateNode(node.id, { role: nextRole });
      return statusRef.current ?? EMPTY_RELAY_STATUS;
    });
  };

  const handleRemoveNode = async (nodeId: string) => {
    if (targetClient === null) return;
    await applyRelayRequest(
      `remove-${nodeId}`,
      async () => {
        if (typeof targetClient.requestApiJson === 'function') {
          const res = await targetClient.requestApiJson<unknown>(
            'DELETE',
            `/remote-connections/relays/nodes/${encodeURIComponent(nodeId)}`,
          );
          return relayStatusSchema.parse(res);
        }
        if (pluginConn !== null) return pluginConn.removeNode(nodeId);
        return statusRef.current ?? EMPTY_RELAY_STATUS;
      },
      t('st.conn.relay.removed'),
    );
  };

  const handleRefreshSub = async (subId: string) => {
    if (targetClient === null) return;
    await applyRelayRequest(
      `sub-refresh-${subId}`,
      async () => {
        if (typeof targetClient.requestApiJson === 'function') {
          const res = await targetClient.requestApiJson<unknown>(
            'POST',
            `/remote-connections/relays/subscriptions/${encodeURIComponent(subId)}/refresh`,
          );
          return relayStatusSchema.parse(res);
        }
        if (pluginConn !== null) return pluginConn.refreshSubscription(subId);
        return statusRef.current ?? EMPTY_RELAY_STATUS;
      },
      t('st.conn.relay.subRefreshed'),
    );
  };

  const handleRemoveSub = async (subId: string) => {
    if (targetClient === null) return;
    await applyRelayRequest(
      `sub-remove-${subId}`,
      async () => {
        if (typeof targetClient.requestApiJson === 'function') {
          const res = await targetClient.requestApiJson<unknown>(
            'DELETE',
            `/remote-connections/relays/subscriptions/${encodeURIComponent(subId)}`,
          );
          return relayStatusSchema.parse(res);
        }
        if (pluginConn !== null) return pluginConn.removeSubscription(subId);
        return statusRef.current ?? EMPTY_RELAY_STATUS;
      },
      t('st.conn.relay.removed'),
    );
  };

  const copySnippet = async (value: string) => {
    try {
      await copyTextToClipboard(value);
      setFeedback({ tone: 'success', text: t('st.conn.ext.copied') });
    } catch (error) {
      setFeedback({ tone: 'error', text: errorText(locale, error) });
    }
  };

  const parsedPort = Number.parseInt(deployPort, 10);
  const parsedStunPort = Number.parseInt(deployStunPort, 10);
  const deployRecipe = useMemo(() => {
    const { publicHost, basePath } = parsePublicEndpoint(deployUrl);
    return generateRelayDeployRecipe(deployTarget, {
      publicHost,
      basePath,
      port: Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 9440,
      stunPort:
        Number.isInteger(parsedStunPort) && parsedStunPort >= 0 && parsedStunPort <= 65535
          ? parsedStunPort
          : 3478,
      region: deployRegion.trim() || 'SG',
      nodeId: deployNodeId.trim() || 'sg-1',
    });
  }, [deployTarget, deployUrl, parsedPort, parsedStunPort, deployRegion, deployNodeId]);

  const activeNodeSlotText = (node: RelayNodeLiveStatus): string => {
    if (node.slot === 'home') return t('st.conn.relay.role.home');
    if (node.slot === 'standby') return t('st.conn.relay.role.standby');
    if (node.slot === 'connecting') return t('st.conn.relay.state.connecting');
    if (node.slot === 'error') return t('st.conn.relay.state.error');
    if (node.slot === 'offline') return t('st.conn.relay.state.offline');
    if (node.slot === 'disabled') return t('st.conn.relay.state.disabled');
    if (node.role === 'backup-only' || node.slot === 'backup-only') return t('st.conn.relay.role.backup');
    return t('st.conn.relay.role.auto');
  };

  const preferredNodeId = status?.policy?.preferredNodeId ?? null;
  const preferredNode = preferredNodeId === null
    ? undefined
    : status?.nodes.find((node) => node.id === preferredNodeId);
  const activeHomeNode = status?.homeNodeId === undefined
    ? undefined
    : status?.nodes.find((node) => node.id === status.homeNodeId);

  const showFallbackNotice =
    preferredNodeId !== null &&
    status !== null &&
    (Boolean(status.preferredFallbackReason) ||
      (status.homeNodeId !== undefined && status.homeNodeId !== preferredNodeId) ||
      (preferredNode !== undefined && !preferredNode.connected));

  const fallbackNoticeText = useMemo(() => {
    if (!showFallbackNotice || preferredNodeId === null || status === null) return null;
    const preferredName = preferredNode !== undefined ? nodeLabel(preferredNode) : preferredNodeId;
    const serverSummary = status.preferredFallbackReason?.trim();
    const nonRedundantSummary =
      serverSummary !== undefined && serverSummary !== '' && !/^locked node\b/i.test(serverSummary)
        ? serverSummary
        : undefined;
    const reason =
      preferredNode?.lastError?.trim() ||
      nonRedundantSummary ||
      t('st.conn.relay.state.offline');
    if (activeHomeNode !== undefined && activeHomeNode.id !== preferredNodeId) {
      return t('st.conn.relay.fallbackNotice', {
        preferred: preferredName,
        active: nodeLabel(activeHomeNode),
        reason,
      });
    }
    return t('st.conn.relay.fallbackNoticeNoActive', {
      preferred: preferredName,
      reason,
    });
  }, [showFallbackNotice, preferredNodeId, status, preferredNode, activeHomeNode, t]);

  const headerActions =
    targetClient !== null && status !== null && status.nodes.length > 0 ? (
      <>
        <button
          type="button"
          onClick={() => { void handleReprobe(); }}
          disabled={busy !== null}
          className={`${COMPACT_PILL_BUTTON} border-hairline bg-paper text-ink-soft hover:border-hairline-strong hover:text-ink`}
          data-conn-relay-probe
        >
          <Icon
            name="refresh"
            size={12}
            className={busy === 'probe' ? 'animate-spin motion-reduce:animate-none' : ''}
          />
          <span>{busy === 'probe' ? t('st.conn.relay.probing') : t('st.conn.relay.reprobe')}</span>
        </button>
        <button
          type="button"
          aria-pressed={preferredNodeId === null}
          onClick={() => {
            if (preferredNodeId !== null) void handleAutoRoute();
          }}
          disabled={busy !== null}
          className={`${COMPACT_PILL_BUTTON} ${
            preferredNodeId === null
              ? 'border-selected-ink/35 bg-selected text-selected-ink cursor-default'
              : 'border-hairline bg-paper text-ink-soft hover:border-hairline-strong hover:text-ink'
          }`}
          data-conn-relay-auto-route
        >
          {preferredNodeId === null ? <Icon name="check" size={12} /> : null}
          <span>{t('st.conn.relay.autoRoute')}</span>
        </button>
      </>
    ) : undefined;

  return (
    <SectionCard id="st-card-conn-relay" title={t('st.conn.relay.title')} actions={headerActions}>
      <div className="space-y-4" data-conn-relay>
        <p className="max-w-[62ch] text-[12.5px] leading-snug text-ink-soft">{t('st.conn.relay.intro')}</p>

        {targetClient === null ? (
          <Hint>{t('st.remote.controlUnavailable')}</Hint>
        ) : loading && status === null ? (
          <Hint>{t('st.spaces.loading')}</Hint>
        ) : readError !== null && status === null ? (
          <div className="space-y-1">
            <p role="alert" className="max-w-[62ch] text-[12.5px] leading-snug text-danger">{readError}</p>
            <div>
              <button
                type="button"
                onClick={() => { void loadStatus(); }}
                className={ROW_ACTION}
                data-conn-relay-retry
              >
                {t('st.conn.ext.retry')}
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <form onSubmit={(event) => { void handleQuickAdd(event); }} data-conn-relay-add-bar>
              <SettingField
                label={t('st.conn.relay.inputLabel')}
                htmlFor="conn-relay-quick-input"
                layout="stack"
                help={t('st.conn.relay.inputHint')}
              >
                <div className="flex items-center gap-2">
                  <input
                    id="conn-relay-quick-input"
                    data-conn-relay-input
                    value={quickInput}
                    spellCheck={false}
                    onChange={(event) => { setQuickInput(event.target.value); }}
                    placeholder="kiki-relay://relay.example.com · https://team.example.com/relays.json"
                    className="min-w-0 flex-1 rounded-md bg-ink/[0.04] px-2.5 py-2 font-mono text-[12px] text-ink outline-none focus:bg-panel focus:shadow-[inset_0_0_0_1px_var(--color-hairline-strong)]"
                  />
                  <button
                    type="submit"
                    disabled={busy !== null || quickInput.trim() === ''}
                    className={`${SECONDARY_BUTTON} shrink-0`}
                    data-conn-relay-add
                  >
                    {busy === 'add' ? t('st.conn.relay.adding') : t('st.conn.relay.add')}
                  </button>
                </div>
              </SettingField>
            </form>

            {fallbackNoticeText !== null ? (
              <div
                role="status"
                data-conn-relay-fallback
                className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-amber-rule/50 bg-amber-card px-3 py-2 text-[12px] leading-snug text-amber-ink"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <Icon name="warning" size={14} className="shrink-0" />
                  <span className="min-w-0 break-words">{fallbackNoticeText}</span>
                </div>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => { void handleAutoRoute(); }}
                  data-conn-relay-clear-lock
                  className="inline-flex h-6.5 shrink-0 items-center rounded-md border border-amber-rule/50 bg-paper/80 px-2 text-[11.5px] font-normal text-amber-ink transition-colors hover:bg-paper disabled:opacity-45"
                >
                  {t('st.conn.relay.clearLock')}
                </button>
              </div>
            ) : null}

            {status !== null && status.nodes.length === 0 && status.subscriptions.length === 0 ? (
              <p className="text-[12px] text-ink-faint" data-conn-relay-empty>{t('st.conn.relay.empty')}</p>
            ) : null}

            {status !== null && status.nodes.length > 0 ? (
              <div
                className="overflow-hidden rounded-lg border border-hairline bg-paper"
                data-conn-relay-nodes=""
              >
                <div className="hidden grid-cols-[minmax(160px,1.35fr)_minmax(118px,1fr)_72px_68px_138px] items-center gap-x-3 border-b border-hairline bg-ink/[0.025] px-3 py-1.5 text-[11px] font-normal text-ink-faint sm:grid">
                  <span>{t('st.conn.relay.colNode')}</span>
                  <span>{t('st.conn.relay.colCaps')}</span>
                  <span>{t('st.conn.relay.colRtt')}</span>
                  <span>{t('st.conn.relay.colSlot')}</span>
                  <span className="text-right">{t('st.conn.relay.colActions')}</span>
                </div>
                <div className="divide-y divide-hairline/80">
                  {status.nodes.map((node) => {
                    const isManual = node.subscriptionId === undefined;
                    const isLocked = preferredNodeId === node.id;
                    const needsReconnect = node.enabled && (node.slot === 'offline' || node.slot === 'error');
                    const capChips = buildCapabilityChips(node, t);
                    const rttLabel = formatNodeRtt(node, t);
                    const probeAgeLabel = formatProbeAgeText(node.probeAgeMs, t);
                    const rowToneClass = isLocked
                      ? needsReconnect
                        ? 'bg-amber-card/45'
                        : 'bg-selected/25'
                      : '';
                    return (
                      <div
                        key={node.id}
                        data-conn-relay-node={node.id}
                        data-locked={isLocked ? 'true' : undefined}
                        className={`grid grid-cols-1 items-center gap-x-3 gap-y-2 px-3 py-2.5 sm:grid-cols-[minmax(160px,1.35fr)_minmax(118px,1fr)_72px_68px_138px] ${rowToneClass}`}
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5 text-[13px] text-ink">
                            <span
                              aria-hidden
                              className={`h-2 w-2 shrink-0 rounded-full ${statusDotClass(node)}`}
                            />
                            <span className={`truncate ${node.slot === 'home' || isLocked ? 'font-bold' : 'font-normal'}`}>
                              {nodeLabel(node)}
                            </span>
                            {node.region !== undefined && node.region !== '' ? (
                              <span
                                data-conn-relay-region={node.region}
                                className="shrink-0 rounded border border-hairline bg-ink/[0.04] px-1.5 py-0.5 font-mono text-[10.5px] leading-3.5 text-ink-soft"
                              >
                                {node.region}
                              </span>
                            ) : null}
                            {!isManual ? (
                              <span className="shrink-0 rounded border border-hairline px-1.5 py-0.5 text-[10.5px] leading-3.5 text-ink-faint">
                                {t('st.conn.relay.sourceSub')}
                              </span>
                            ) : null}
                          </div>
                          <p className="truncate font-mono text-[11px] text-ink-faint" title={node.url}>
                            {node.url}
                          </p>
                          {node.lastError !== undefined && node.lastError !== '' ? (
                            <p className="break-all text-[11.5px] text-danger">{node.lastError}</p>
                          ) : null}
                        </div>

                        <div className="flex flex-wrap items-center gap-1" data-conn-relay-caps={node.id}>
                          {capChips.length > 0 ? (
                            capChips.map((chip) => (
                              <span
                                key={chip.key}
                                title={chip.title}
                                data-conn-relay-cap={chip.key}
                                className={`rounded border px-1.5 py-0.5 font-mono text-[10.5px] leading-3.5 ${
                                  chip.tone === 'success'
                                    ? 'border-success/35 bg-success/10 text-success'
                                    : chip.tone === 'selected'
                                      ? 'border-selected-ink/30 bg-selected/60 text-selected-ink'
                                      : 'border-hairline bg-ink/[0.035] text-ink-soft'
                                }`}
                              >
                                {chip.label}
                              </span>
                            ))
                          ) : (
                            <span className="font-mono text-[11px] text-ink-faint">
                              {t('st.conn.relay.unknownRtt')}
                            </span>
                          )}
                        </div>

                        <div
                          className="font-mono text-[12px] leading-4 text-ink tabular-nums"
                          data-conn-relay-rtt={node.id}
                          title={probeAgeLabel !== undefined ? `${rttLabel} · ${probeAgeLabel}` : rttLabel}
                        >
                          <div>{rttLabel}</div>
                          {probeAgeLabel !== undefined ? (
                            <div className="mt-0.5 text-[10.5px] text-ink-faint">{probeAgeLabel}</div>
                          ) : null}
                        </div>

                        <div>
                          <span
                            data-conn-relay-node-role={node.slot}
                            className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[11px] leading-4 ${slotBadgeClass(node)}`}
                          >
                            {activeNodeSlotText(node)}
                          </span>
                        </div>

                        <div className="flex flex-col items-start gap-1.5 sm:items-end">
                          <div className="flex flex-wrap items-center gap-1 sm:justify-end">
                            {needsReconnect ? (
                              <button
                                type="button"
                                onClick={() => { void handleReconnectNode(node); }}
                                disabled={busy !== null}
                                data-conn-relay-reconnect={node.id}
                                className={`${COMPACT_PILL_BUTTON} border-accent/35 bg-accent-soft/60 px-1.5 text-accent-ink hover:bg-accent-soft`}
                              >
                                <Icon
                                  name="refresh"
                                  size={12}
                                  className={busy === `reconnect-${node.id}` ? 'animate-spin motion-reduce:animate-none' : ''}
                                />
                                <span>
                                  {busy === `reconnect-${node.id}`
                                    ? t('st.conn.relay.reconnecting')
                                    : t('st.conn.relay.reconnect')}
                                </span>
                              </button>
                            ) : null}
                            <button
                              type="button"
                              aria-pressed={isLocked}
                              onClick={() => { void handleToggleLockNode(node); }}
                              disabled={busy !== null || !node.enabled}
                              data-conn-relay-lock={node.id}
                              className={`${COMPACT_PILL_BUTTON} px-1.5 ${
                                isLocked
                                  ? 'border-selected-ink/40 bg-selected text-selected-ink'
                                  : 'border-hairline bg-paper text-ink-soft hover:border-hairline-strong hover:text-ink'
                              }`}
                            >
                              <Icon name="lock" size={12} />
                              <span>{t(isLocked ? 'st.conn.relay.locked' : 'st.conn.relay.lock')}</span>
                            </button>
                          </div>
                          {isManual ? (
                            <div className="flex items-center gap-1.5 sm:justify-end">
                              <button
                                type="button"
                                onClick={() => { void handleToggleNodeRole(node); }}
                                disabled={busy !== null}
                                className={ROW_ACTION}
                                data-conn-relay-role-toggle={node.id}
                              >
                                {node.role === 'backup-only' ? t('st.conn.relay.role.backup') : t('st.conn.relay.role.auto')}
                              </button>
                              <Toggle
                                id={`conn-relay-enable-${node.id}`}
                                layout="bare"
                                label={t('st.conn.relay.enabledLabel')}
                                checked={node.enabled}
                                disabled={busy !== null}
                                onChange={() => { void handleToggleNodeEnabled(node); }}
                              />
                              <button
                                type="button"
                                onClick={() => { void handleRemoveNode(node.id); }}
                                disabled={busy !== null}
                                className={ICON_BUTTON}
                                title={t('st.conn.relay.remove')}
                                aria-label={t('st.conn.relay.remove')}
                                data-conn-relay-remove={node.id}
                              >
                                <Icon name="close" size={14} />
                              </button>
                            </div>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {status !== null ? (
              <SettingsBox data-conn-relay-policy="">
                <div>
                  <SettingField
                    label={t('st.conn.relay.p2pEnabled')}
                    help={t('st.conn.relay.p2pEnabledHint')}
                    htmlFor="conn-relay-policy-p2p"
                  >
                    <Toggle
                      id="conn-relay-policy-p2p"
                      layout="bare"
                      label={t('st.conn.relay.p2pEnabled')}
                      checked={status.policy?.p2pEnabled !== false}
                      disabled={busy !== null}
                      dataAttr="data-conn-relay-p2p-toggle"
                      onChange={(checked) => {
                        void runPolicyPatch('policy-p2p', { p2pEnabled: checked });
                      }}
                    />
                  </SettingField>
                </div>
                <div>
                  <SettingField
                    label={t('st.conn.relay.tcpWssOnly')}
                    help={t('st.conn.relay.tcpWssOnlyHint')}
                    htmlFor="conn-relay-policy-tcp-only"
                  >
                    <Toggle
                      id="conn-relay-policy-tcp-only"
                      layout="bare"
                      label={t('st.conn.relay.tcpWssOnly')}
                      checked={status.policy?.relayTcpWssOnly === true}
                      disabled={busy !== null}
                      dataAttr="data-conn-relay-tcp-only-toggle"
                      onChange={(checked) => {
                        void runPolicyPatch('policy-tcp-only', { relayTcpWssOnly: checked });
                      }}
                    />
                  </SettingField>
                </div>
              </SettingsBox>
            ) : null}

            {status !== null && status.subscriptions.length > 0 ? (
              <SettingsBox data-conn-relay-subscriptions="">
                {status.subscriptions.map((sub) => {
                  const subNodesCount = status.nodes.filter((n) => n.subscriptionId === sub.id).length;
                  return (
                    <div key={sub.id} className="flex items-center justify-between gap-3 py-1" data-conn-relay-sub={sub.id}>
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-ink">
                          <span className="truncate font-normal">{sub.label ?? sub.url}</span>
                          <span className="text-[11.5px] text-ink-soft">
                            {t('st.conn.relay.subCount', { count: subNodesCount })}
                          </span>
                        </div>
                        <p className="truncate font-mono text-[11px] text-ink-faint">{sub.url}</p>
                        {sub.lastError !== undefined && sub.lastError !== '' ? (
                          <p className="break-all text-[11.5px] text-danger">{sub.lastError}</p>
                        ) : null}
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={() => { void handleRefreshSub(sub.id); }}
                          disabled={busy !== null}
                          className={ICON_BUTTON}
                          title={t('st.conn.ext.refresh')}
                          aria-label={t('st.conn.ext.refresh')}
                          data-conn-relay-sub-refresh={sub.id}
                        >
                          <Icon name="refresh" size={14} />
                        </button>
                        <button
                          type="button"
                          onClick={() => { void handleRemoveSub(sub.id); }}
                          disabled={busy !== null}
                          className={ICON_BUTTON}
                          title={t('st.conn.relay.remove')}
                          aria-label={t('st.conn.relay.remove')}
                          data-conn-relay-sub-remove={sub.id}
                        >
                          <Icon name="close" size={14} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </SettingsBox>
            ) : null}

            <details className="rounded-lg border border-hairline/80 bg-paper/60 px-3.5 py-2.5" data-conn-relay-deploy>
              <summary
                className="cursor-pointer select-none text-[12.5px] font-bold text-ink hover:text-ink"
                data-conn-relay-deploy-toggle
              >
                {t('st.conn.relay.deployTitle')}
              </summary>
              <div className="mt-3 space-y-3">
                <SettingField label={t('st.conn.relay.deployPublicUrl')} htmlFor="conn-relay-deploy-url" layout="stack">
                  <input
                    id="conn-relay-deploy-url"
                    data-conn-relay-deploy-url
                    value={deployUrl}
                    spellCheck={false}
                    onChange={(event) => { setDeployUrl(event.target.value); }}
                    className="w-full rounded-md bg-ink/[0.04] px-2.5 py-1.5 font-mono text-[12px] text-ink outline-none focus:bg-panel focus:shadow-[inset_0_0_0_1px_var(--color-hairline-strong)]"
                  />
                </SettingField>
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                  <SettingField label={t('st.conn.relay.deployPort')} htmlFor="conn-relay-deploy-port" layout="stack">
                    <input
                      id="conn-relay-deploy-port"
                      data-conn-relay-deploy-port
                      value={deployPort}
                      inputMode="numeric"
                      onChange={(event) => { setDeployPort(event.target.value); }}
                      className="w-full rounded-md bg-ink/[0.04] px-2.5 py-1.5 font-mono text-[12px] text-ink outline-none focus:bg-panel focus:shadow-[inset_0_0_0_1px_var(--color-hairline-strong)]"
                    />
                  </SettingField>
                  <SettingField label={t('st.conn.relay.deployStunPort')} htmlFor="conn-relay-deploy-stun-port" layout="stack">
                    <input
                      id="conn-relay-deploy-stun-port"
                      data-conn-relay-deploy-stun-port
                      value={deployStunPort}
                      inputMode="numeric"
                      onChange={(event) => { setDeployStunPort(event.target.value); }}
                      className="w-full rounded-md bg-ink/[0.04] px-2.5 py-1.5 font-mono text-[12px] text-ink outline-none focus:bg-panel focus:shadow-[inset_0_0_0_1px_var(--color-hairline-strong)]"
                    />
                  </SettingField>
                  <SettingField label={t('st.conn.relay.deployRegion')} htmlFor="conn-relay-deploy-region" layout="stack">
                    <input
                      id="conn-relay-deploy-region"
                      data-conn-relay-deploy-region
                      value={deployRegion}
                      spellCheck={false}
                      onChange={(event) => { setDeployRegion(event.target.value); }}
                      className="w-full rounded-md bg-ink/[0.04] px-2.5 py-1.5 font-mono text-[12px] text-ink outline-none focus:bg-panel focus:shadow-[inset_0_0_0_1px_var(--color-hairline-strong)]"
                    />
                  </SettingField>
                  <SettingField label={t('st.conn.relay.deployNodeId')} htmlFor="conn-relay-deploy-node-id" layout="stack">
                    <input
                      id="conn-relay-deploy-node-id"
                      data-conn-relay-deploy-node-id
                      value={deployNodeId}
                      spellCheck={false}
                      onChange={(event) => { setDeployNodeId(event.target.value); }}
                      className="w-full rounded-md bg-ink/[0.04] px-2.5 py-1.5 font-mono text-[12px] text-ink outline-none focus:bg-panel focus:shadow-[inset_0_0_0_1px_var(--color-hairline-strong)]"
                    />
                  </SettingField>
                </div>

                <SettingField label={t('st.conn.relay.deployTargetLabel')} layout="stack">
                  <div className="space-y-2">
                    <div
                      className="flex flex-wrap gap-1.5"
                      role="tablist"
                      aria-label={t('st.conn.relay.deployTargetLabel')}
                    >
                      {DEPLOY_TARGETS.map((item) => {
                        const selected = deployTarget === item.id;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            role="tab"
                            aria-selected={selected}
                            data-conn-relay-deploy-tab={item.id}
                            data-conn-relay-proxy-tab={item.id}
                            onClick={() => { setDeployTarget(item.id); }}
                            className={`${SECONDARY_BUTTON} ${selected ? 'border-selected-ink/40 bg-selected text-selected-ink' : ''}`}
                          >
                            {t(item.labelKey)}
                          </button>
                        );
                      })}
                    </div>
                    <div className="flex min-w-0 items-start gap-2">
                      <pre
                        data-conn-relay-deploy-recipe={deployTarget}
                        data-conn-relay-deploy-proxy
                        className="max-h-72 min-w-0 flex-1 overflow-auto rounded-md border border-hairline/70 bg-ink/[0.035] px-2.5 py-2 font-mono text-[11.5px] leading-[1.55] text-ink-soft"
                      >
                        {deployRecipe}
                      </pre>
                      <button
                        type="button"
                        onClick={() => { void copySnippet(deployRecipe); }}
                        className={ICON_BUTTON}
                        title={t('connect.copyLink')}
                        aria-label={t('connect.copyLink')}
                        data-conn-relay-copy-recipe
                      >
                        <Icon name="copy" size={14} />
                      </button>
                    </div>
                  </div>
                </SettingField>
              </div>
            </details>
          </div>
        )}

        <FeedbackLine feedback={feedback} />
      </div>
    </SectionCard>
  );
}
