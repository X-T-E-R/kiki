// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';

import type { RelayStatus, RemoteConnection } from '@kiki/protocol';

import {
  browsableRemote, completeConnectionEndpoint, connectionAddress, connectionIdOfSpaceKey, connectionStateTone, dedupeCanonicalGuiConnections, endpointIssue, endpointNetworkKind, fingerprint, formatByteCount, formatPairingCode, formatPairingUri, identityBlock, pairingCodeIssue, parsePairingUri,
  invitationBlock, labelIssue, readExtendedRemoteConnection, readIdentityBlock, readInvitationBlock, remoteSpaceKey, remoteSpaceScope,
  remoteSummaryView, purposeKeys, shouldAcceptRelayStatusRevision, spacePlatformLabel,
} from './remoteConnections';
import { dedupeSshHostsForOverview } from '../components/SpacesOverviewPage';
import { buildRemoteCandidateRoutes } from '../components/settings/remote/RemotePathDiagnostics';
import { configureSpaceStorage } from './spaceStorage';
import { readHomeViewRoute, writeSpaceViewRoute } from './spaceViewState';
import { connectionFailureText } from '../components/settings/remote/parts';

const A = '9d5b4bd0-8f2b-4a1f-9f37-52c1b48a1a01';
const B = '7b1f5a36-9d24-4e58-b1c7-6f30a2e8b604';
const identity = { homeId: '0f4c6e1a-2b7d-4a3e-9c11-7d0a51b2c301', hostId: 'gpu-box', protocol: 1 as const };

function record(overrides: Partial<RemoteConnection> = {}): RemoteConnection {
  return {
    id: A, label: 'Workstation B', endpoint: 'https://b.example.test:8443', target: identity,
    credentialRef: A, purposes: ['gui'], enabled: true, backgroundSummary: false, state: 'online', activeLeases: 0,
    ...overrides,
  };
}

describe('remote space keys', () => {
  it('round-trips a connection id and refuses anything else', () => {
    expect(remoteSpaceKey(A)).toBe(`remote:${A}`);
    expect(connectionIdOfSpaceKey(`remote:${A}`)).toBe(A);
    expect(connectionIdOfSpaceKey('main')).toBeNull();
    expect(connectionIdOfSpaceKey('remote:not-a-uuid')).toBeNull();
    expect(remoteSpaceScope(A)).toEqual({ homeId: `remote:${A}`, scopeId: `remote:${A}` });
  });

  it('keeps two connections’ reading positions apart even with the same session id', () => {
    configureSpaceStorage({ homeId: remoteSpaceKey(A) });
    writeSpaceViewRoute('/s/shared-id', remoteSpaceKey(A));
    configureSpaceStorage({ homeId: remoteSpaceKey(B) });
    expect(readHomeViewRoute(remoteSpaceKey(B), remoteSpaceKey(B))).toBeUndefined();
    writeSpaceViewRoute('/s/other-id', remoteSpaceKey(B));
    configureSpaceStorage({ homeId: remoteSpaceKey(A) });
    expect(readHomeViewRoute(remoteSpaceKey(A), remoteSpaceKey(A))).toBe('/s/shared-id');
    configureSpaceStorage({ homeId: remoteSpaceKey(B) });
    expect(readHomeViewRoute(remoteSpaceKey(B), remoteSpaceKey(B))).toBe('/s/other-id');
    configureSpaceStorage(null);
  });
});

describe('purpose and state', () => {
  it('only a browsable connection is a space', () => {
    expect(browsableRemote(record())).toBe(true);
    expect(browsableRemote(record({ purposes: ['bridge'] }))).toBe(false);
    expect(browsableRemote(record({ enabled: false }))).toBe(false);
    expect(browsableRemote(record({ state: 'disabled' }))).toBe(false);
    // A connection waiting for approval is still the person's space to open.
    expect(browsableRemote(record({ state: 'authentication_required' }))).toBe(true);
  });

  it('labels the purposes the record really carries', () => {
    expect(purposeKeys(record({ purposes: ['gui'] }))).toEqual(['st.remote.purpose.gui']);
    expect(purposeKeys(record({ purposes: ['bridge'] }))).toEqual(['st.remote.purpose.bridge']);
    expect(purposeKeys(record({ purposes: ['gui', 'bridge'] }))).toEqual(['st.remote.purpose.gui', 'st.remote.purpose.bridge']);
  });
});

describe('readings that survive an offline peer', () => {
  const summary = { value: { online: true as const, busy_sessions: 3, needs_you_sessions: 2, revision: 'r-1', as_of: 5 }, lastSeen: 1_000, stale: false };

  it('shows the last known counts and marks an old reading', () => {
    const fresh = remoteSummaryView(record({ summary }), 30_000);
    expect(fresh).toEqual({ busy: 3, needsYou: 2, asOf: 1_000, stale: false });
    const stale = remoteSummaryView(record({ summary }), 1_000 + 120_000);
    expect(stale?.stale).toBe(true);
    expect(stale?.busy).toBe(3);
    expect(remoteSummaryView(record(), 30_000)).toBeNull();
  });

  it('keeps the server’s own stale flag and surfaces platform, borrowable tools, and rtt', () => {
    expect(remoteSummaryView(record({ summary: { ...summary, stale: true } }), 1_100)?.stale).toBe(true);
    const enriched = remoteSummaryView(
      record({
        rttMs: 14,
        summary: {
          ...summary,
          value: { ...summary.value, platform: 'win32', borrowable_tool_count: 4 },
        },
      }),
      1_100,
    );
    expect(enriched).toEqual({
      busy: 3,
      needsYou: 2,
      asOf: 1_000,
      stale: false,
      platform: 'win32',
      borrowableTools: 4,
      rttMs: 14,
    });
    expect(spacePlatformLabel('win32')).toBe('Windows');
    expect(spacePlatformLabel('linux')).toBe('Linux');
    expect(spacePlatformLabel('darwin')).toBe('macOS');
    expect(spacePlatformLabel(undefined)).toBeUndefined();
  });

  it('reads an address without the scheme or path and classifies its network kind', () => {
    expect(connectionAddress('https://b.example.test:8443')).toBe('b.example.test:8443');
    expect(connectionAddress('https://b.example.test')).toBe('b.example.test');
    expect(connectionAddress('not a url')).toBe('not a url');
    expect(endpointNetworkKind('http://192.168.10.20:58627')).toBe('lan');
    expect(endpointNetworkKind('http://10.0.0.5:58627')).toBe('lan');
    expect(endpointNetworkKind('http://172.20.1.5:58627')).toBe('lan');
    expect(endpointNetworkKind('http://100.64.0.42:58627')).toBe('tailscale');
    expect(endpointNetworkKind('https://macbook.tailnet.ts.net')).toBe('tailscale');
    expect(endpointNetworkKind('https://kiki.example.test')).toBe('https');
    expect(endpointNetworkKind('http://192.0.2.20:58627')).toBe('other');
  });

  it('keeps a long id recognizable without printing all of it', () => {
    expect(fingerprint(identity.homeId)).toBe('0f4c6e1a…c301');
    expect(fingerprint('short')).toBe('short');
  });
});

describe('what the person carries between two Kikis', () => {
  it('round-trips an identity block', () => {
    const parsed = readIdentityBlock(identityBlock(identity, 'Workstation B'));
    expect(parsed).toEqual({ ok: true, identity, label: 'Workstation B' });
  });

  it('round-trips an invitation with its target identity', () => {
    const token = 'kiki-invitation-token-0000000000000000000000';
    const parsed = readInvitationBlock(invitationBlock({ invitation: token, target: identity, label: 'Home laptop' }));
    expect(parsed).toEqual({ ok: true, invitation: token, target: identity, label: 'Home laptop' });
  });

  it('refuses a bare code instead of inventing a target', () => {
    const token = 'kiki-invitation-token-0000000000000000000000';
    expect(readInvitationBlock(token)).toEqual({ ok: false, problem: 'st.remote.paste.targetMissing' });
    expect(readIdentityBlock(token)).toEqual({ ok: false, problem: 'st.remote.paste.invitationOnly' });
  });

  it('refuses malformed or mismatched blocks', () => {
    expect(readInvitationBlock('{ not json')).toEqual({ ok: false, problem: 'st.remote.paste.invalid' });
    expect(readInvitationBlock(identityBlock(identity))).toEqual({ ok: false, problem: 'st.remote.paste.notInvitation' });
    expect(readIdentityBlock(invitationBlock({ invitation: 'x'.repeat(40), target: identity }))).toEqual({ ok: false, problem: 'st.remote.paste.notIdentity' });
    expect(readInvitationBlock(JSON.stringify({ kiki: 'kiki.connection-invitation/1', invitation: 'x'.repeat(40) })))
      .toEqual({ ok: false, problem: 'st.remote.paste.targetMissing' });
    // A target that is not a real identity is not accepted either.
    expect(readInvitationBlock(JSON.stringify({ kiki: 'kiki.connection-invitation/1', invitation: 'x'.repeat(40), target: { homeId: 'nope', hostId: 'h', protocol: 1 } })))
      .toEqual({ ok: false, problem: 'st.remote.paste.targetMissing' });
    // A future protocol is not this contract.
    expect(readIdentityBlock(JSON.stringify({ kiki: 'kiki.identity/1', identity: { ...identity, protocol: 2 } })))
      .toEqual({ ok: false, problem: 'st.remote.paste.notIdentity' });
  });
});

describe('field checks', () => {
  it('accepts the addresses the server accepts, and refuses the rest', () => {
    expect(endpointIssue('https://b.example.test')).toBeNull();
    expect(endpointIssue('http://127.0.0.1:5523')).toBeNull();
    expect(endpointIssue('http://localhost:5523')).toBeNull();
    expect(endpointIssue('http://192.168.1.40:5523')).toBeNull();
    expect(endpointIssue('http://100.64.1.8:5523')).toBeNull();
    expect(endpointIssue('http://host.tailnet.ts.net:5523')).toBeNull();
    expect(endpointIssue('http://b.example.test')).toBe('st.remote.endpoint.tls');
    expect(endpointIssue('https://user:pass@b.example.test')).toBe('st.remote.endpoint.invalid');
    expect(endpointIssue('https://b.example.test/api')).toBe('st.remote.endpoint.invalid');
    expect(endpointIssue('https://b.example.test?x=1')).toBe('st.remote.endpoint.invalid');
    expect(endpointIssue('b.example.test')).toBe('st.remote.endpoint.invalid');
    expect(endpointIssue('')).toBe('st.remote.endpoint.required');
    expect(completeConnectionEndpoint('192.168.1.40:5523')).toBe('http://192.168.1.40:5523');
    expect(completeConnectionEndpoint('b.example.test')).toBe('https://b.example.test');
  });

  it('accepts a blank name and a 4+4 pairing code', () => {
    expect(labelIssue('Workstation B')).toBeNull();
    expect(labelIssue('   ')).toBeNull();
    expect(labelIssue('x'.repeat(129))).toBe('st.remote.label.tooLong');
    expect(formatPairingCode('k9f27x4m')).toBe('K9F2-7X4M');
    expect(pairingCodeIssue('K9F2-7X4M')).toBeNull();
    expect(pairingCodeIssue('k9f2 7x4m')).toBeNull();
    expect(pairingCodeIssue('')).toBe('st.remote.code.required');
    expect(pairingCodeIssue('K9F2-7X4')).toBe('st.remote.code.invalid');
    const uri = formatPairingUri({ endpoint: 'http://192.168.1.40:5523', code: 'k9f27x4m' });
    expect(uri).toBe('kiki://pair?endpoint=http%3A%2F%2F192.168.1.40%3A5523&code=K9F2-7X4M');
    expect(parsePairingUri(uri)).toEqual({ endpoint: 'http://192.168.1.40:5523', code: 'K9F2-7X4M' });
    const tlsFingerprint = '0123456789abcdef'.repeat(4);
    const fingerprintUri = formatPairingUri({ endpoint: 'http://192.168.1.40:5523', code: 'k9f27x4m', fingerprint: tlsFingerprint });
    expect(parsePairingUri(fingerprintUri)).toEqual({ endpoint: 'http://192.168.1.40:5523', code: 'K9F2-7X4M', fingerprint: tlsFingerprint });
    expect(parsePairingUri(`${uri}&fp=not-a-fingerprint`)).toBeUndefined();
    expect(parsePairingUri('kiki://pair?endpoint=http%3A%2F%2F192.168.1.40%3A5523&code=bad')).toBeUndefined();
    expect(parsePairingUri('https://b.example.test')).toBeUndefined();
  });
});

describe('server refusals in the person’s terms', () => {
  it('maps the reasons the connection layer states', () => {
    expect(connectionFailureText('inbound_disabled')).toBe('st.remote.fail.inboundDisabled');
    expect(connectionFailureText('identity_changed')).toBe('st.remote.fail.identity');
    expect(connectionFailureText('connection_requires_tls')).toBe('st.remote.endpoint.tls');
    expect(connectionFailureText('gui_connection_required')).toBe('st.remote.fail.guiRequired');
    expect(connectionFailureText('invalid_pairing_code')).toBe('st.remote.fail.pairingCode');
    expect(connectionFailureText('pairing_rate_limited')).toBe('st.remote.fail.pairingRate');
  });

  it('leaves an unknown reason for the caller to pass through', () => {
    expect(connectionFailureText('something_new')).toBeNull();
  });
});

describe('calm 5-tone states, canonical deduplication, candidate routes & SSH dedup', () => {
  it('promotes high-RTT (>=1000ms) online peers to degraded and maps 5-tone states', () => {
    const healthy = readExtendedRemoteConnection(record({ endpoint: 'https://100.64.0.10:19918', rttMs: 14 }));
    expect(healthy.state).toBe('online');
    expect(healthy.activeTransport).toBe('tailscale');
    expect(connectionStateTone(healthy.state)).toBe('online');

    const relayedSlow = readExtendedRemoteConnection(record({ endpoint: 'https://100.64.0.20:19918', rttMs: 2134 }));
    expect(relayedSlow.state).toBe('degraded');
    expect(connectionStateTone(relayedSlow.state)).toBe('degraded');

    const recovering = readExtendedRemoteConnection(
      Object.assign(record({ state: 'offline' }), { state: 'reconnecting', retryAttempt: 2 }),
    );
    expect(recovering.state).toBe('reconnecting');
    expect(recovering.retryAttempt).toBe(2);
    expect(connectionStateTone(recovering.state)).toBe('reconnecting');
  });

  it('coalesces duplicate GUI records for the same homeId and drops self-loopback + bridge-only ghosts', () => {
    const localHome = '11111111-0000-4000-8000-000000000001';
    const laptopHome = '22222222-0000-4000-8000-000000000002';
    const staleLaptop = record({
      id: A,
      label: 'Studio Laptop (stale)',
      target: { homeId: laptopHome, hostId: 'laptop-old', protocol: 1 },
      state: 'offline',
      lastConnectedAt: 100,
    });
    const liveLaptop = record({
      id: B,
      label: 'Studio Laptop',
      target: { homeId: laptopHome, hostId: 'laptop-live', protocol: 1 },
      state: 'online',
      rttMs: 42,
      lastConnectedAt: 200,
    });
    const ghostBridge = record({
      id: '3c1f5a36-9d24-4e58-b1c7-6f30a2e8b699',
      purposes: ['bridge'],
      target: { homeId: laptopHome, hostId: 'laptop-live', protocol: 1 },
    });
    const selfLoop = record({
      id: '4c1f5a36-9d24-4e58-b1c7-6f30a2e8b698',
      target: { homeId: localHome, hostId: 'self', protocol: 1 },
    });
    const deduped = dedupeCanonicalGuiConnections([staleLaptop, ghostBridge, selfLoop, liveLaptop], localHome);
    expect(deduped.map((item) => item.id)).toEqual([B]);
  });

  it('builds candidate routes including LAN, VPN, Relay and reverse peer_socket grant', () => {
    const peer = record({
      endpoint: 'https://100.64.0.20:19918',
      endpoints: ['https://192.168.1.50:19918', 'https://100.64.0.20:19918'],
      relayEndpoints: ['wss://relay.example.test/stream/abc'],
    });
    const routes = buildRemoteCandidateRoutes(peer, 'aaaa1111-2222-3333-4444-555555555555');
    expect(routes.map((r) => ({ transport: r.transport, active: r.active }))).toEqual([
      { transport: 'tailscale', active: true },
      { transport: 'lan', active: false },
      { transport: 'relay', active: false },
      { transport: 'peer_socket', active: false },
    ]);
  });

  it('deduplicates SSH host aliases against raw IP entries while keeping distinct explicit users apart', () => {
    const hosts = [
      { id: 'raw-ip', name: '192.168.1.50', hostname: '192.168.1.50', source: 'ssh-config' as const },
      { id: 'studio-mac', name: 'Studio Mac', hostname: '192.168.1.50', user: 'dev', source: 'kiki' as const },
      { id: 'gpu-alice', name: 'gpu-alice', hostname: '10.0.0.9', user: 'alice', source: 'kiki' as const },
      { id: 'gpu-bob', name: 'gpu-bob', hostname: '10.0.0.9', user: 'bob', source: 'kiki' as const },
    ];
    const deduped = dedupeSshHostsForOverview(hosts);
    expect(deduped.map((h) => h.id)).toEqual(['studio-mac', 'gpu-alice', 'gpu-bob']);
  });
});

describe('Relay v2 revision guard & RemotePathDiagnostics P2P/transit provenance', () => {
  it('guards relay status updates by monotonic revision and formats byte counts honestly', () => {
    const base: RelayStatus = {
      schemaVersion: 1,
      inboundEnabled: true,
      standbyNodeIds: [],
      nodes: [],
      subscriptions: [],
      revision: 5,
    };
    expect(shouldAcceptRelayStatusRevision(null, base)).toBe(true);
    expect(shouldAcceptRelayStatusRevision(base, { ...base, revision: 6 })).toBe(true);
    expect(shouldAcceptRelayStatusRevision(base, { ...base, revision: 5 })).toBe(true);
    expect(shouldAcceptRelayStatusRevision(base, { ...base, revision: 4 })).toBe(false);
    expect(shouldAcceptRelayStatusRevision(base, { ...base, revision: undefined })).toBe(false);
    expect(formatByteCount(undefined)).toBeUndefined();
    expect(formatByteCount(840)).toBe('840 B');
    expect(formatByteCount(2048)).toBe('2.0 KiB');
    expect(formatByteCount(3_670_016)).toBe('3.5 MiB');

    const p2pExt = readExtendedRemoteConnection(
      record({
        activeTransport: 'relay',
        forceRelay: true,
        pathSnapshot: {
          revision: 4,
          carrier: 'p2p_ice',
          pinVerified: true,
          hops: ['This computer', 'Studio MacBook Air'],
          rttMs: 24,
        },
      }),
    );
    expect(p2pExt.activeTransport).toBe('p2p_ice');
    expect(p2pExt.forceRelay).toBe(true);
    expect(p2pExt.pathSnapshot?.pinVerified).toBe(true);
  });
});
