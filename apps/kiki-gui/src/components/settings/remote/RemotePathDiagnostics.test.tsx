// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RemoteConnection } from '@kiki/protocol';

import { I18nProvider } from '../../../i18n';
import { RemotePathDiagnostics } from './RemotePathDiagnostics';

const A = '9d5b4bd0-8f2b-4a1f-9f37-52c1b48a1a01';
const B = '7b1f5a36-9d24-4e58-b1c7-6f30a2e8b604';
const C = '4e8a2c11-3d95-4b72-a6e0-1c9d7f5b3a22';
const identity = { homeId: '0f4c6e1a-2b7d-4a3e-9c11-7d0a51b2c301', hostId: 'gpu-box', protocol: 1 as const };

function makeRecord(overrides: Partial<RemoteConnection> = {}): RemoteConnection {
  return {
    id: A,
    label: 'Studio MacBook Air',
    endpoint: 'https://studio.example.test:8443',
    target: identity,
    credentialRef: A,
    purposes: ['gui'],
    enabled: true,
    backgroundSummary: false,
    state: 'online',
    activeLeases: 1,
    ...overrides,
  };
}

const mounted: Root[] = [];
const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };

beforeAll(() => { env.IS_REACT_ACT_ENVIRONMENT = true; });
afterAll(() => { env.IS_REACT_ACT_ENVIRONMENT = false; });
beforeEach(() => { localStorage.setItem('kiki.locale', 'en'); });
afterEach(async () => {
  for (const root of mounted.splice(0)) await act(async () => { root.unmount(); });
  document.body.replaceChildren();
});

describe('RemotePathDiagnostics P2P ICE, transit hops, E2EE provenance & forceRelay', () => {
  it('renders verified P2P ICE provenance, draining carrier, transit hops, honest missing metrics, and forceRelay switch', async () => {
    const onToggleForceRelay = vi.fn();

    const p2pRecord = makeRecord({
      activeTransport: 'p2p_ice',
      forceRelay: false,
      pathSnapshot: {
        revision: 4,
        carrier: 'p2p_ice',
        pinVerified: true,
        hops: ['This computer', 'Studio MacBook Air'],
        localCandidate: '192.168.1.42:54321 (srflx)',
        remoteCandidate: '203.0.113.18:49812 (srflx)',
        rttMs: 24,
        bytesSent: 1_572_864,
        bytesReceived: 4_194_304,
        drainingCarrier: 'relay',
      },
    });
    const unverifiedTransitRecord = makeRecord({
      id: B,
      label: 'Lab Workstation',
      activeTransport: 'relay_transit',
      forceRelay: true,
      pathSnapshot: {
        revision: 2,
        carrier: 'relay_transit',
        pinVerified: false,
        hops: ['This computer', 'EU-FRA', 'SG-1', 'Lab Workstation'],
      },
    });

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    mounted.push(root);

    await act(async () => {
      root.render(
        <I18nProvider>
          <RemotePathDiagnostics record={p2pRecord} onToggleForceRelay={onToggleForceRelay} />
          <RemotePathDiagnostics record={unverifiedTransitRecord} onToggleForceRelay={onToggleForceRelay} />
        </I18nProvider>,
      );
    });

    const p2pBox = container.querySelector(`[data-remote-path-diagnostics="${A}"]`)!;
    expect(p2pBox.textContent).toContain('P2P · ICE');
    expect(p2pBox.querySelector('[data-remote-e2ee-badge="verified"]')?.textContent).toContain('E2EE pinned');
    expect(p2pBox.querySelector('[data-remote-draining="relay"]')?.textContent).toContain('Draining Relay');
    expect(p2pBox.querySelector('[data-remote-ice-pair]')?.textContent).toContain('192.168.1.42:54321 (srflx)');
    expect(p2pBox.querySelector('[data-remote-ice-pair]')?.textContent).toContain('203.0.113.18:49812 (srflx)');
    expect(p2pBox.querySelector('[data-remote-metric="latency"]')?.textContent).toContain('24 ms');
    expect(p2pBox.querySelector('[data-remote-metric="bytes"]')?.textContent).toContain('1.5 MiB');
    expect(p2pBox.querySelector('[data-remote-metric="bytes"]')?.textContent).toContain('4.0 MiB');

    const forceRelaySwitch = p2pBox.querySelector<HTMLButtonElement>(`[data-remote-force-relay="${A}"]`)!;
    await act(async () => { forceRelaySwitch.click(); });
    expect(onToggleForceRelay).toHaveBeenCalledWith(true);

    const transitBox = container.querySelector(`[data-remote-path-diagnostics="${B}"]`)!;
    expect(transitBox.textContent).toContain('Relay transit');
    expect(transitBox.querySelector('[data-remote-e2ee-badge="verified"]')).toBeNull();
    expect(transitBox.querySelector('[data-remote-e2ee-badge="pending"]')?.textContent).toContain('Pin pending');
    expect(transitBox.querySelector('[data-remote-hops]')?.textContent).toContain('EU-FRA');
    expect(transitBox.querySelector('[data-remote-hops]')?.textContent).toContain('SG-1');
    expect(transitBox.querySelector('[data-remote-metric="latency"]')?.textContent).toContain('—');
    expect(transitBox.querySelector('[data-remote-metric="bytes"]')?.textContent).toContain('—');
    expect(transitBox.querySelector('[data-remote-metric="bytes"]')?.textContent).not.toContain('0 B');
  });

  it('does not show verified E2EE, draining badge, or active RTT for an offline peer with a cached pathSnapshot', async () => {
    const offlineCachedRecord = makeRecord({
      id: C,
      label: 'Offline Workstation',
      state: 'offline',
      activeTransport: 'p2p_ice',
      pathSnapshot: {
        revision: 9,
        carrier: 'p2p_ice',
        pinVerified: true,
        hops: ['This computer', 'Offline Workstation'],
        drainingCarrier: 'relay',
        rttMs: 18,
        rttMeasuredAt: Date.now() - 5_000,
      },
    });

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    mounted.push(root);

    await act(async () => {
      root.render(
        <I18nProvider>
          <RemotePathDiagnostics record={offlineCachedRecord} />
        </I18nProvider>,
      );
    });

    const offlineBox = container.querySelector(`[data-remote-path-diagnostics="${C}"]`)!;
    expect(offlineBox.querySelector('[data-remote-e2ee-badge="verified"]')).toBeNull();
    expect(offlineBox.querySelector('[data-remote-draining]')).toBeNull();
    expect(offlineBox.querySelector('[data-remote-metric="latency"]')?.textContent).toContain('—');
    expect(offlineBox.querySelector('[data-remote-metric="latency"]')?.textContent).not.toContain('18 ms');
  });
});
