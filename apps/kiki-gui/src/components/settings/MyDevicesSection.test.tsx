// @vitest-environment jsdom

/**
 * Settings › My devices: onboarding (enable + join/SAS/first-join preview/confirm),
 * steady-state overview & device roster, pending join approval, conflict diff
 * resolution, local exceptions restore-follow, on-demand enable/mode, credential
 * grant/rotate/revoke, portable memory toggle, and leave confirmation.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PersonalSyncInvite, PersonalSyncJoinPreview, PersonalSyncStatus } from '@kiki/protocol';

import { HostProvider, browserHost } from '../../host';
import { I18nProvider } from '../../i18n';
import type { KikiClient } from '../../lib/client';
import type { PersonalSyncApi } from '../../lib/personalSync';
import { ConnectionContext, type ConnectionValue } from '../../state/connection';
import { MyDevicesSection } from './MyDevicesSection';

const containers: HTMLDivElement[] = [];
const roots: Root[] = [];
const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT: boolean;
};

const LAB_ID = '1111111111111111aaaa';
const DORM_ID = '2222222222222222bbbb';
const MAC_ID = '3333333333333333cccc';
const VAULT_ID = 'abcdef0123456789abcdef0123456789';

function makeUnconfiguredStatus(): PersonalSyncStatus {
  return {
    initialized: false,
    running: false,
    devices: [],
    spaces: [],
    credentialShares: [],
  };
}

function makeSteadyStatus(overrides?: Partial<PersonalSyncStatus>): PersonalSyncStatus {
  const now = new Date(Date.now() - 120_000).toISOString();
  return {
    vaultId: VAULT_ID,
    storeUrl: 'http://127.0.0.1:9440',
    deviceId: LAB_ID,
    initialized: true,
    running: true,
    devices: [
      {
        deviceId: LAB_ID,
        label: 'Lab Workstation',
        platform: 'linux',
        self: true,
        lastSyncedAt: now,
        online: true,
        state: 'active',
      },
      {
        deviceId: DORM_ID,
        label: 'Dorm Desktop',
        platform: 'win32',
        self: false,
        lastSyncedAt: now,
        online: true,
        state: 'active',
      },
      {
        deviceId: MAC_ID,
        label: 'Travel MacBook',
        platform: 'darwin',
        self: false,
        lastSyncedAt: new Date(Date.now() - 86_400_000).toISOString(),
        online: false,
        state: 'active',
      },
    ],
    spaces: [
      {
        spaceId: 'main',
        joined: true,
        paused: false,
        savedLocally: true,
        pendingUploadCount: 0,
        uploadedSeq: 42,
        appliedSeq: 42,
        remoteHeadSeq: 42,
        lastSyncedAt: now,
        needsNewSession: true,
        localExceptionCount: 2,
        localExceptions: [
          {
            unitId: 'agents:reviewer.md',
            kind: 'pinned',
            path: 'agents/reviewer.md',
            at: now,
          },
          {
            unitId: 'skills:latex-check/SKILL.md',
            kind: 'model_override',
            path: 'skills/latex-check/SKILL.md',
            at: now,
          },
        ],
        onDemandCatalog: [
          {
            unitId: 'skills:paper-review/SKILL.md',
            path: 'skills/paper-review/SKILL.md',
            domain: 'skills',
            enabled: false,
          },
          {
            unitId: 'skills:slide-deck/SKILL.md',
            path: 'skills/slide-deck/SKILL.md',
            domain: 'skills',
            enabled: true,
          },
        ],
        unresolvedConflicts: [],
        missingDependencies: [],
        externalAssets: [],
        localInvalid: [],
        includePortableMemories: false,
        onDemandCatalogCount: 1,
      },
    ],
    credentialShares: [
      {
        credentialId: 'provider:openai',
        authorizedDeviceIds: [LAB_ID, DORM_ID],
        scopeFingerprint: 'sha256:9f8e7d6c5b4a',
        revision: '3',
      },
    ],
    ...overrides,
  };
}

function makeFakeApi(initialStatus: PersonalSyncStatus): PersonalSyncApi & {
  _setStatus: (next: PersonalSyncStatus) => void;
  _setJoinRequests: (next: unknown[]) => void;
} {
  let currentStatus = initialStatus;
  let currentRequests: unknown[] = [];

  const api: PersonalSyncApi & {
    _setStatus: (next: PersonalSyncStatus) => void;
    _setJoinRequests: (next: unknown[]) => void;
  } = {
    _setStatus: (next) => { currentStatus = next; },
    _setJoinRequests: (next) => { currentRequests = next; },
    status: vi.fn(async () => currentStatus),
    devices: vi.fn(async () => ({ devices: currentStatus.devices, snapshots: [] })),
    init: vi.fn(async () => {
      currentStatus = makeSteadyStatus();
      return { vaultId: VAULT_ID, deviceId: LAB_ID };
    }),
    createInvite: vi.fn(async (): Promise<PersonalSyncInvite> => ({
      inviteId: 'inv00112233',
      vaultId: VAULT_ID,
      sasCode: 'A1B2C3',
      joinUri: `kiki-sync://join?vault=${VAULT_ID}&invite=inv00112233&sas=A1B2C3&store=http%3A%2F%2F127.0.0.1%3A9440`,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      createdAt: new Date().toISOString(),
      status: 'pending',
    })),
    listJoinRequests: vi.fn(async () => ({ requests: currentRequests })),
    cancelInvite: vi.fn(async () => ({ ok: true })),
    join: vi.fn(async () => ({ deviceId: MAC_ID, vaultId: VAULT_ID })),
    joinStatus: vi.fn(async () => ({ approved: false })),
    joinPreview: vi.fn(async (): Promise<PersonalSyncJoinPreview> => ({
      toReceive: [{ unitId: 'agents:writer.md', path: 'agents/writer.md', domain: 'agents' }],
      toKeepLocal: [{ unitId: 'skills:local-script/SKILL.md', path: 'skills/local-script/SKILL.md', domain: 'skills' }],
      conflicts: [
        {
          unitId: 'instructions:global.md',
          kind: 'initial_divergence',
          path: 'instructions/global.md',
          domain: 'instructions',
          detectedAt: new Date().toISOString(),
          state: 'open',
        },
      ],
      spaceIds: ['main'],
    })),
    joinConfirm: vi.fn(async () => {
      currentStatus = makeSteadyStatus();
      return { spaceIds: ['main'] };
    }),
    approve: vi.fn(async ({ deviceId } = {}) => {
      currentRequests = [];
      return { approved: deviceId ? [deviceId] : [] };
    }),
    removeDevice: vi.fn(async () => ({ ok: true })),
    syncNow: vi.fn(async () => ({ ok: true })),
    pause: vi.fn(async () => ({ ok: true })),
    resume: vi.fn(async () => ({ ok: true })),
    leave: vi.fn(async () => {
      currentStatus = makeUnconfiguredStatus();
      return { ok: true };
    }),
    spaceStatus: vi.fn(async () => currentStatus.spaces[0]!),
    conflicts: vi.fn(async () => ({ conflicts: currentStatus.spaces[0]?.unresolvedConflicts ?? [] })),
    resolveConflict: vi.fn(async () => ({ ok: true })),
    setAvailability: vi.fn(async () => ({ ok: true })),
    enableOnDemand: vi.fn(async () => ({ ok: true })),
    setException: vi.fn(async () => ({ ok: true })),
    batchToggle: vi.fn(async () => ({ commandId: 'cmd-1' })),
    commandStatus: vi.fn(async () => ({})),
    grantCredential: vi.fn(async () => ({ ok: true })),
    rotateCredential: vi.fn(async () => ({ ok: true })),
    revokeCredential: vi.fn(async () => ({ ok: true })),
    listCredentialShares: vi.fn(async () => ({ shares: currentStatus.credentialShares })),
    listSupplements: vi.fn(async () => ({ supplements: [] })),
    putSupplement: vi.fn(async () => ({ ok: true })),
    deleteSupplement: vi.fn(async () => ({ ok: true })),
    setMemoryLane: vi.fn(async () => ({ ok: true })),
  };
  return api;
}

function makeConnectionValue(api: PersonalSyncApi): ConnectionValue {
  const client = {
    baseUrl: 'http://127.0.0.1:58627',
    klient: {
      rest: {
        personalSync: api,
        homes: { list: vi.fn(async () => ({ homes: [] })) },
      },
    },
    meta: vi.fn(async () => ({ version: '0.7.6' })),
  } as unknown as KikiClient;

  return {
    config: { url: 'http://127.0.0.1:58627', token: 'test-token' },
    client,
    localClient: client,
    meta: null,
    connectionId: null,
    spaceKey: 'local:main',
    sshLabel: null,
  } as unknown as ConnectionValue;
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function renderSection(api: PersonalSyncApi): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.append(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const connection = makeConnectionValue(api);

  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/settings/devices']}>
          <HostProvider host={browserHost}>
            <ConnectionContext.Provider value={connection}>
              <I18nProvider>
                <MyDevicesSection />
              </I18nProvider>
            </ConnectionContext.Provider>
          </HostProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await flush();
  await flush();
  return container;
}

async function setInput(element: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function click(element: Element): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await flush();
}

beforeAll(() => {
  vi.stubGlobal('navigator', { language: 'en-US' });
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  for (const root of roots.splice(0)) root.unmount();
  for (const container of containers.splice(0)) container.remove();
});

afterAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
  vi.unstubAllGlobals();
});

describe('MyDevicesSection', () => {
  it('renders onboarding, shows self-host command, and initializes auto-sync', async () => {
    const api = makeFakeApi(makeUnconfiguredStatus());
    const container = await renderSection(api);

    expect(container.querySelector('[data-devices-onboarding]')).not.toBeNull();
    expect(container.textContent).toContain('kiki sync store serve --data-dir ~/.kiki-sync-store');

    const urlInput = container.querySelector<HTMLInputElement>('[data-devices-store-url]')!;
    const labelInput = container.querySelector<HTMLInputElement>('[data-devices-init-label]')!;
    await setInput(urlInput, 'http://127.0.0.1:9440');
    await setInput(labelInput, 'Lab Workstation');

    const submit = container.querySelector('[data-devices-init-submit]')!;
    await click(submit);
    await flush();

    expect(api.init).toHaveBeenCalledWith({
      storeUrl: 'http://127.0.0.1:9440',
      spaceIds: ['main'],
      deviceLabel: 'Lab Workstation',
    });
    expect(container.querySelector('[data-devices-steady]')).not.toBeNull();
  });

  it('walks join flow: paste URI, display SAS, check approval, show first-join preview, and confirm', async () => {
    const api = makeFakeApi(makeUnconfiguredStatus());
    const container = await renderSection(api);

    await click(container.querySelector('[data-devices-onboard-tab="join"]')!);

    const uriInput = container.querySelector<HTMLInputElement>('[data-devices-join-uri]')!;
    const labelInput = container.querySelector<HTMLInputElement>('[data-devices-join-label]')!;
    const joinUri = `kiki-sync://join?vault=${VAULT_ID}&invite=inv00112233&sas=A1B2C3&store=http%3A%2F%2F127.0.0.1%3A9440`;
    await setInput(uriInput, joinUri);
    await setInput(labelInput, 'Travel MacBook');

    await click(container.querySelector('[data-devices-join-submit]')!);
    expect(api.join).toHaveBeenCalledWith({ joinUri, deviceLabel: 'Travel MacBook' });

    // Waiting state displays formatted SAS verification code
    expect(container.querySelector('[data-devices-join-waiting]')).not.toBeNull();
    expect(container.querySelector('[data-devices-join-sas]')?.textContent).toBe('A1B 2C3');

    // Once approved, checking status loads first-join preview
    vi.mocked(api.joinStatus).mockResolvedValueOnce({ approved: true });
    await click(container.querySelector('[data-devices-join-check]')!);
    await flush();

    expect(api.joinPreview).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-devices-join-preview]')).not.toBeNull();
    expect(container.querySelector('[data-devices-preview-bucket="receive"]')?.textContent).toContain('agents/writer.md');
    expect(container.querySelector('[data-devices-preview-bucket="keep-local"]')?.textContent).toContain('skills/local-script/SKILL.md');
    expect(container.querySelector('[data-devices-preview-bucket="conflicts"]')?.textContent).toContain('instructions/global.md');

    await click(container.querySelector('[data-devices-join-confirm]')!);
    await flush();

    expect(api.joinConfirm).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-devices-steady]')).not.toBeNull();
  });

  it('renders steady state, supports sync/pause/invite/remove and approves pending join requests', async () => {
    const api = makeFakeApi(makeSteadyStatus());
    api._setJoinRequests([
      {
        inviteId: 'inv-new',
        sasCode: '9F4E2A',
        submittedAt: new Date(Date.now() - 30_000).toISOString(),
        device: {
          deviceId: '4444444444444444dddd',
          label: 'Studio iMac',
          platform: 'darwin',
        },
      },
    ]);
    const container = await renderSection(api);

    expect(container.querySelector('[data-devices-status-badge]')?.textContent).toContain('Auto-synced');
    expect(container.querySelector('[data-devices-needs-new-session]')).not.toBeNull();
    expect(container.querySelector('[data-devices-attention]')).toBeNull();
    expect(container.querySelectorAll('[data-device-row]').length).toBe(3);

    // Approve pending join request
    expect(container.querySelector('[data-devices-join-request="4444444444444444dddd"]')).not.toBeNull();
    await click(container.querySelector('[data-devices-approve="4444444444444444dddd"]')!);
    expect(api.approve).toHaveBeenCalledWith({ deviceId: '4444444444444444dddd' });

    // Sync now + Pause
    await click(container.querySelector('[data-devices-sync-now]')!);
    expect(api.syncNow).toHaveBeenCalledWith('main');

    await click(container.querySelector('[data-devices-pause-toggle]')!);
    expect(api.pause).toHaveBeenCalledWith('main');

    // Add device invite dialog shows QR, SAS, link, and supports cancel
    await click(container.querySelector('[data-devices-add-trigger]')!);
    await flush();
    const dialog = document.querySelector('[data-devices-invite-dialog]');
    expect(dialog).not.toBeNull();
    expect(dialog?.querySelector('[data-devices-invite-qr]')).not.toBeNull();
    expect(dialog?.querySelector('[data-devices-invite-sas]')?.textContent).toBe('A1B 2C3');
    await click(dialog!.querySelector('[data-devices-invite-cancel]')!);
    expect(api.cancelInvite).toHaveBeenCalledWith('inv00112233');

    // Remove another device with explicit two-consequence confirmation
    await click(container.querySelector(`[data-device-remove="${DORM_ID}"]`)!);
    const confirmBtn = document.querySelector(`[data-device-remove-confirm="${DORM_ID}"]`)!;
    expect(confirmBtn).not.toBeNull();
    await click(confirmBtn);
    expect(api.removeDevice).toHaveBeenCalledWith(DORM_ID);
  });

  it('surfaces conflicts with text diff, invalid local files, and external assets, and resolves conflicts', async () => {
    const base = makeSteadyStatus();
    const withIssues: PersonalSyncStatus = {
      ...base,
      spaces: [
        {
          ...base.spaces[0]!,
          unresolvedConflicts: [
            {
              unitId: 'agents:reviewer.md',
              kind: 'modify_modify',
              path: 'agents/reviewer.md',
              domain: 'agents',
              localPreview: 'model: gpt-5\nstyle: concise\n',
              remotePreview: 'model: gemini-4\nstyle: concise\n',
              detectedAt: new Date(Date.now() - 60_000).toISOString(),
              state: 'open',
            },
          ],
          localInvalid: [
            { path: 'agents/broken.md', reason: 'Invalid YAML frontmatter on line 4' },
          ],
          externalAssets: [
            {
              assetId: 'skills/ocr/models/det-v4.onnx',
              unitId: 'skills:ocr/SKILL.md',
              sha256: 'a'.repeat(64),
              sizeBytes: 18_400_000,
              sourceHint: 'https://assets.example.test/det-v4.onnx',
              platforms: ['win32', 'darwin'],
              availableOnDevice: false,
              reason: 'Exceeds inline sync budget',
            },
          ],
        },
      ],
    };

    const api = makeFakeApi(withIssues);
    const container = await renderSection(api);

    expect(container.querySelector('[data-devices-attention]')).not.toBeNull();
    expect(container.querySelector('[data-devices-invalid-files]')?.textContent).toContain('agents/broken.md');
    expect(container.querySelector('[data-devices-external-assets]')?.textContent).toContain('17.5 MB');

    // Expand conflict row to inspect diff and resolve
    const conflictBtn = container.querySelector('[data-device-conflict="agents:reviewer.md"] button')!;
    await click(conflictBtn);
    const diff = container.querySelector('[data-device-conflict-diff="agents:reviewer.md"]');
    expect(diff?.textContent).toContain('model: gpt-5');
    expect(diff?.textContent).toContain('model: gemini-4');

    await click(container.querySelector('[data-conflict-resolve="take_remote"]')!);
    expect(api.resolveConflict).toHaveBeenCalledWith({
      spaceId: 'main',
      unitId: 'agents:reviewer.md',
      resolution: 'take_remote',
    });
  });

  it('handles local exceptions restore-follow, on-demand enable, credentials grant/rotate/revoke, memory lane and leave', async () => {
    const api = makeFakeApi(makeSteadyStatus());
    const container = await renderSection(api);

    // 1. Exceptions & on-demand catalog
    const exceptionsDetails = container.querySelector<HTMLDetailsElement>('[data-devices-exceptions-fold]')!;
    exceptionsDetails.open = true;
    await click(container.querySelector('[data-exception-restore="agents:reviewer.md"]')!);
    expect(api.setException).toHaveBeenCalledWith({
      spaceId: 'main',
      unitId: 'agents:reviewer.md',
      action: 'restore_follow',
    });

    await click(container.querySelector('[data-on-demand-enable="skills:paper-review/SKILL.md"]')!);
    expect(api.enableOnDemand).toHaveBeenCalledWith({
      spaceId: 'main',
      unitId: 'skills:paper-review/SKILL.md',
    });

    // 2. Authorized credentials: never leaks secrets, grants, rotates, revokes
    const credDetails = container.querySelector<HTMLDetailsElement>('[data-devices-credentials-fold]')!;
    credDetails.open = true;
    await click(container.querySelector('[data-credential-edit="provider:openai"]')!);
    await click(container.querySelector(`[data-credential-grant-device="provider:openai:${MAC_ID}"]`)!);
    await click(container.querySelector('[data-credential-grant-save="provider:openai"]')!);
    expect(api.grantCredential).toHaveBeenCalledWith({
      credentialId: 'provider:openai',
      authorizedDeviceIds: [LAB_ID, DORM_ID, MAC_ID],
      scopeFingerprint: 'sha256:9f8e7d6c5b4a',
    });

    await click(container.querySelector('[data-credential-rotate="provider:openai"]')!);
    expect(api.rotateCredential).toHaveBeenCalledWith('provider:openai');

    await click(container.querySelector(`[data-credential-revoke="provider:openai:${DORM_ID}"]`)!);
    await click(document.querySelector('[data-credential-revoke-confirm]')!);
    expect(api.revokeCredential).toHaveBeenCalledWith({
      credentialId: 'provider:openai',
      deviceId: DORM_ID,
    });

    // 3. Portable memory toggle & leave sync
    const memoryFold = container.querySelector<HTMLDetailsElement>('[data-devices-space-memory-fold]')!;
    memoryFold.open = true;
    await click(container.querySelector('[data-devices-memory-toggle]')!);
    expect(api.setMemoryLane).toHaveBeenCalledWith({ spaceId: 'main', enabled: true });

    await click(container.querySelector('[data-devices-leave]')!);
    await click(document.querySelector('[data-devices-leave-confirm]')!);
    expect(api.leave).toHaveBeenCalledTimes(1);
  });
});
