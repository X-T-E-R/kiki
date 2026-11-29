// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../../i18n';
import { ExternalConnectionSection } from './ExternalConnectionSection';

const sha256 = 'b'.repeat(64);
const source = 'https://github.com/X-T-E-R/kiki-plugins/releases/download/plugins-cloudflare-20261010.1/kiki-cloudflare-0.1.1.zip';
const plan = {
  id: 'kiki-cloudflare',
  fingerprint: 'a'.repeat(64),
  changes: [],
  consentRequired: true,
  contributions: ['entry'],
  contextTokens: 0,
  unsupported: [],
  version: '0.1.1',
};
const info = { id: 'kiki-cloudflare', displayName: 'Cloudflare Tunnel', enabled: true, globalEnabled: true, state: 'ok' as const, version: '0.1.1' };
const list = vi.fn(async () => []);
const marketplace = vi.fn(async () => ({
  configured: true,
  entries: [{ id: 'kiki-cloudflare', tier: 'official' as const, displayName: 'Cloudflare Tunnel', source, sha256 }],
}));
const preview = vi.fn(async () => plan);
const install = vi.fn(async () => info);
const plugins = {
  marketplace,
  preview,
  install,
  info: vi.fn(async () => info),
  setEnabled: vi.fn(async () => ({ ok: true as const })),
  installPrerequisite: vi.fn(async () => ({ ok: true as const })),
  panelBridge: vi.fn(async () => ({ result: {} })),
};
const requestApiJson = vi.fn<(...args: unknown[]) => Promise<unknown>>();
const client: {
  klient: { global: { plugins: { list: typeof list } }; rest: { plugins: typeof plugins } };
  requestApiJson?: typeof requestApiJson;
} = { klient: { global: { plugins: { list } }, rest: { plugins } } };

vi.mock('../../state/connection', () => ({
  useConnection: () => ({ client }),
}));

const mounted: Root[] = [];
const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };
beforeAll(() => { environment.IS_REACT_ACT_ENVIRONMENT = true; });
afterAll(() => { environment.IS_REACT_ACT_ENVIRONMENT = false; });
beforeEach(() => {
  localStorage.setItem('kiki.locale', 'en');
  list.mockClear();
  marketplace.mockClear();
  preview.mockClear();
  install.mockClear();
  requestApiJson.mockReset();
  delete client.requestApiJson;
  marketplace.mockResolvedValue({
    configured: true,
    entries: [{ id: 'kiki-cloudflare', tier: 'official' as const, displayName: 'Cloudflare Tunnel', source, sha256 }],
  });
});
afterEach(async () => {
  for (const root of mounted.splice(0)) await act(async () => { root.unmount(); });
  document.body.replaceChildren();
});

async function render() {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  mounted.push(root);
  await act(async () => { root.render(<I18nProvider><ExternalConnectionSection /></I18nProvider>); });
  return container;
}

describe('External connection Cloudflare install', () => {
  it('renders the market install and sends the published checksum', async () => {
    const container = await render();
    const button = await vi.waitFor(() => {
      const found = container.querySelector<HTMLButtonElement>('[data-conn-ext-install]');
      expect(found).not.toBeNull();
      return found!;
    });
    expect(button.textContent).toContain('Install Cloudflare plugin');
    await act(async () => { button.click(); });
    await vi.waitFor(() => { expect(preview).toHaveBeenCalledWith({ source, sha256 }); });
    const confirm = document.querySelector<HTMLButtonElement>('[data-confirm-action="confirm"]');
    expect(confirm).not.toBeNull();
    await act(async () => { confirm!.click(); });
    await vi.waitFor(() => {
      expect(install).toHaveBeenCalledWith({ source, sha256, fingerprint: plan.fingerprint, consent: true });
    });
  });

  it('says the market did not list Cloudflare instead of installing the bare id', async () => {
    marketplace.mockResolvedValue({ configured: true, entries: [] });
    const container = await render();
    const button = await vi.waitFor(() => {
      const found = container.querySelector<HTMLButtonElement>('[data-conn-ext-install]');
      expect(found).not.toBeNull();
      return found!;
    });
    await act(async () => { button.click(); });
    await vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('did not list Cloudflare');
    });
    expect(preview).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
  });
});

describe('External connection Encrypted Relay (kiki-relay)', () => {
  it('adds a kiki-relay:// share link and renders Home + Standby RTT status alongside reverse-proxy snippets', async () => {
    const emptyStatus = {
      schemaVersion: 1 as const,
      inboundEnabled: true,
      standbyNodeIds: [],
      nodes: [],
      subscriptions: [],
    };
    const populatedStatus = {
      schemaVersion: 1 as const,
      inboundEnabled: true,
      hostFingerprint: 'a'.repeat(64),
      homeNodeId: 'relay-hk',
      standbyNodeIds: ['relay-sg'],
      nodes: [
        {
          id: 'relay-hk',
          label: 'HK Edge',
          url: 'wss://relay-hk.example.com/relay',
          role: 'auto' as const,
          enabled: true,
          tokenConfigured: true,
          slot: 'home' as const,
          connected: true,
          rttMs: 18,
          publishedStreamUrl: `wss://relay-hk.example.com/relay/v1/stream?target=${'a'.repeat(64)}`,
        },
        {
          id: 'relay-sg',
          label: 'SG Backup',
          url: 'wss://relay-sg.example.com',
          role: 'auto' as const,
          enabled: true,
          tokenConfigured: false,
          subscriptionId: 'sub-team',
          slot: 'standby' as const,
          connected: true,
          rttMs: 41,
          publishedStreamUrl: `wss://relay-sg.example.com/v1/stream?target=${'a'.repeat(64)}`,
        },
      ],
      subscriptions: [
        {
          id: 'sub-team',
          url: 'https://team.example.com/relays.json',
          label: 'Lab Relays',
          enabled: true,
        },
      ],
    };

    requestApiJson
      .mockResolvedValueOnce(emptyStatus)
      .mockResolvedValueOnce(populatedStatus)
      .mockResolvedValueOnce(populatedStatus);
    client.requestApiJson = requestApiJson;

    const container = await render();
    const input = await vi.waitFor(() => {
      const found = container.querySelector<HTMLInputElement>('[data-conn-relay-input]');
      expect(found).not.toBeNull();
      return found!;
    });
    expect(container.querySelector('[data-conn-relay-empty]')?.textContent).toContain('No relay nodes configured');

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, 'kiki-relay://relay-hk.example.com/relay?name=HK%20Edge&token=secret123');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const addButton = container.querySelector<HTMLButtonElement>('[data-conn-relay-add]')!;
    await act(async () => { addButton.click(); });

    await vi.waitFor(() => {
      expect(requestApiJson).toHaveBeenCalledWith('POST', '/remote-connections/relays/nodes', {
        body: { uri: 'kiki-relay://relay-hk.example.com/relay?name=HK%20Edge&token=secret123' },
      });
      expect(container.querySelector('[data-conn-relay-node="relay-hk"]')?.textContent).toContain('18 ms');
      expect(container.querySelector('[data-conn-relay-node="relay-hk"]')?.textContent).toContain('Home');
      expect(container.querySelector('[data-conn-relay-node="relay-sg"]')?.textContent).toContain('Standby');
    });

    const nginxTab = container.querySelector<HTMLButtonElement>('[data-conn-relay-proxy-tab="nginx"]')!;
    await act(async () => { nginxTab.click(); });
    expect(container.querySelector('[data-conn-relay-deploy-proxy]')?.textContent).toContain('proxy_buffering off;');

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, 'https://team.example.com/relays.json');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { addButton.click(); });
    await vi.waitFor(() => {
      expect(requestApiJson).toHaveBeenCalledWith('POST', '/remote-connections/relays/subscriptions', {
        body: { url: 'https://team.example.com/relays.json' },
      });
    });
  });

  it('renders multi-region Access Points matrix, lock fallback banner, policy toggles, reconnect, revision guard, and 7 deploy recipes', async () => {
    const rev5Status = {
      schemaVersion: 1 as const,
      revision: 5,
      inboundEnabled: true,
      homeNodeId: 'sg-1',
      standbyNodeIds: ['eu-1'],
      policy: {
        preferredNodeId: 'tyo-1',
        p2pEnabled: true,
        relayTcpWssOnly: false,
      },
      preferredFallbackReason: 'Locked node Tokyo Edge unavailable; temporarily using SG Edge',
      nodes: [
        {
          id: 'sg-1',
          label: 'SG Edge',
          url: 'wss://sg.example.com/kiki-relay',
          role: 'auto' as const,
          enabled: true,
          tokenConfigured: true,
          slot: 'home' as const,
          connected: true,
          rttMs: 42,
          probeAgeMs: 12_000,
          region: 'SG',
          capabilities: {
            impl: 'go' as const,
            carriers: ['wss' as const],
            stunPort: 3478,
            bbr: 'active' as const,
            transitPeers: ['eu-1'],
          },
        },
        {
          id: 'tyo-1',
          label: 'Tokyo Edge',
          url: 'wss://tyo.example.com/kiki-relay',
          role: 'auto' as const,
          enabled: true,
          tokenConfigured: true,
          slot: 'offline' as const,
          connected: false,
          region: 'TYO',
          lastError: 'dial timeout',
          capabilities: {
            impl: 'go' as const,
            carriers: ['wss' as const],
            stunPort: 3478,
            bbr: 'active' as const,
          },
        },
        {
          id: 'eu-1',
          label: 'Frankfurt Transit',
          url: 'wss://eu.example.com/kiki-relay',
          role: 'backup-only' as const,
          enabled: true,
          tokenConfigured: true,
          slot: 'standby' as const,
          connected: true,
          rttMs: 186,
          probeAgeMs: 8_000,
          region: 'EU',
          capabilities: {
            impl: 'go' as const,
            carriers: ['wss' as const],
            bbr: 'active' as const,
            transitPeers: ['sg-1'],
          },
        },
      ],
      subscriptions: [],
    };
    const staleRev3Status = {
      ...rev5Status,
      revision: 3,
      policy: { preferredNodeId: null, p2pEnabled: true, relayTcpWssOnly: false },
      preferredFallbackReason: undefined,
    };
    const rev6TcpOnly = {
      ...rev5Status,
      revision: 6,
      policy: { preferredNodeId: 'tyo-1', p2pEnabled: true, relayTcpWssOnly: true },
    };
    const rev7Cleared = {
      ...rev6TcpOnly,
      revision: 7,
      policy: { preferredNodeId: null, p2pEnabled: true, relayTcpWssOnly: true },
      preferredFallbackReason: undefined,
    };
    const rev8Reconnected = {
      ...rev7Cleared,
      revision: 8,
    };

    requestApiJson
      .mockResolvedValueOnce(rev5Status)
      .mockResolvedValueOnce(staleRev3Status)
      .mockResolvedValueOnce(rev6TcpOnly)
      .mockResolvedValueOnce(rev7Cleared)
      .mockResolvedValueOnce(rev8Reconnected);
    client.requestApiJson = requestApiJson;

    const container = await render();
    await vi.waitFor(() => {
      expect(container.querySelector('[data-conn-relay-node="sg-1"]')).not.toBeNull();
    });

    const sgRow = container.querySelector('[data-conn-relay-node="sg-1"]')!;
    expect(sgRow.textContent).toContain('SG');
    expect(sgRow.textContent).toContain('WSS');
    expect(sgRow.textContent).toContain('STUN');
    expect(sgRow.textContent).toContain('BBR');
    expect(sgRow.textContent).toContain('Transit');
    expect(sgRow.textContent).toContain('42 ms');
    expect(sgRow.textContent).toContain('12s ago');

    // Unprobed offline node shows '—', never '0 ms', and exposes direct Reconnect button
    const tyoRtt = container.querySelector('[data-conn-relay-rtt="tyo-1"]')!;
    expect(tyoRtt.textContent).toContain('—');
    expect(tyoRtt.textContent).not.toContain('0 ms');
    const reconnectBtn = container.querySelector<HTMLButtonElement>('[data-conn-relay-reconnect="tyo-1"]')!;
    expect(reconnectBtn).not.toBeNull();

    // Locked fallback banner prefers the node's root cause and does not duplicate server summary prose
    const fallbackBanner = container.querySelector('[data-conn-relay-fallback]')!;
    expect(fallbackBanner.textContent).toContain('Tokyo Edge');
    expect(fallbackBanner.textContent).toContain('SG Edge');
    expect(fallbackBanner.textContent).toContain('dial timeout');
    expect(fallbackBanner.textContent).not.toContain('Locked node Tokyo Edge unavailable');

    // Re-measure returns a stale revision 3 -> must NOT overwrite revision 5 fallback notice
    const reprobeBtn = container.querySelector<HTMLButtonElement>('[data-conn-relay-probe]')!;
    await act(async () => { reprobeBtn.click(); });
    await vi.waitFor(() => {
      expect(requestApiJson).toHaveBeenCalledWith('POST', '/remote-connections/relays/reprobe', { body: {} });
    });
    expect(container.querySelector('[data-conn-relay-fallback]')).not.toBeNull();

    // Toggle TCP/WSS only sends PATCH /remote-connections/relays/policy
    const tcpOnlySwitch = container.querySelector<HTMLButtonElement>('[data-conn-relay-tcp-only-toggle]')!;
    await act(async () => { tcpOnlySwitch.click(); });
    await vi.waitFor(() => {
      expect(requestApiJson).toHaveBeenCalledWith('PATCH', '/remote-connections/relays/policy', {
        body: { relayTcpWssOnly: true },
      });
    });

    // Clear lock sends preferredNodeId: null
    const clearLockBtn = container.querySelector<HTMLButtonElement>('[data-conn-relay-clear-lock]')!;
    await act(async () => { clearLockBtn.click(); });
    await vi.waitFor(() => {
      expect(requestApiJson).toHaveBeenCalledWith('PATCH', '/remote-connections/relays/policy', {
        body: { preferredNodeId: null },
      });
      expect(container.querySelector('[data-conn-relay-fallback]')).toBeNull();
    });

    // Direct Reconnect calls POST /remote-connections/relays/nodes/tyo-1/reconnect
    await act(async () => { reconnectBtn.click(); });
    await vi.waitFor(() => {
      expect(requestApiJson).toHaveBeenCalledWith('POST', '/remote-connections/relays/nodes/tyo-1/reconnect', {
        body: {},
      });
    });

    // Single-source 7-target deploy recipe generator
    const systemdRecipe = container.querySelector('[data-conn-relay-deploy-recipe]')!;
    expect(systemdRecipe.textContent).toContain('tcp_congestion_control = bbr');
    expect(systemdRecipe.textContent).toContain('/var/lib/kiki-relay/secret');
    const railwayTab = container.querySelector<HTMLButtonElement>('[data-conn-relay-deploy-tab="railway"]')!;
    await act(async () => { railwayTab.click(); });
    expect(container.querySelector('[data-conn-relay-deploy-recipe]')?.textContent).toContain('RELAY_STUN_PORT=0');
  });
});
