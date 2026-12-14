// @vitest-environment jsdom

/**
 * Settings › My devices: onboarding (enable + join/6-digit SAS/first-join preview/confirm),
 * persistent joinPhase recovery, steady-state overview & real watermark status, pending join
 * approval (real sasConfirmCode, never truncated digest), conflict diff resolution (no-base
 * disable + 409 refresh), local exceptions per-kind inverse actions, ordinary-item availability
 * mode switching, credentials grant/rotate/revoke, portable memory toggle, and leave confirmation.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PersonalSyncInvite, PersonalSyncJoinPreview, PersonalSyncStatus } from '@kiki/protocol';

import { HostProvider, browserHost } from '../../host';
import { I18nProvider } from '../../i18n';
import { ApiError, type KikiClient } from '../../lib/client';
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
    joinPhase: 'uninitialized',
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
    storeUrl: 'https://sync.example.test',
    deviceId: LAB_ID,
    initialized: true,
    joinPhase: 'joined',
    confirmedSpaces: ['main'],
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
        spaces: {
          main: {
            appliedSeq: 40,
            remoteHeadSeq: 42,
            pendingApplyCount: 2,
            lastError: 'Waiting for reload',
          },
        },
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
        localExceptionCount: 3,
        localExceptions: [
          {
            unitId: 'agents:reviewer.md',
            kind: 'pinned',
            path: 'agents/reviewer.md',
            at: now,
          },
          {
            unitId: 'skills:deprecated/SKILL.md',
            kind: 'disabled',
            path: 'skills/deprecated/SKILL.md',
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
        credentialId: 'openai_main',
        authorizedDeviceIds: [LAB_ID, DORM_ID],
        scopeFingerprint: 'sha256:old-scope-1111',
        currentScopeFingerprint: 'sha256:new-scope-2222',
        granterDeviceId: LAB_ID,
        revision: '3',
      },
      {
        credentialId: 'anthropic_backup',
        authorizedDeviceIds: [LAB_ID],
        scopeFingerprint: 'sha256:same-scope-3333',
        revision: '1',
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
      sasCode: '482915',
      joinUri: `kiki-sync://join?vault=${VAULT_ID}&invite=inv00112233&sas=482915&store=https%3A%2F%2Fsync.example.test`,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      createdAt: new Date().toISOString(),
      status: 'pending',
    })),
    listJoinRequests: vi.fn(async () => ({ requests: currentRequests })),
    cancelInvite: vi.fn(async () => ({ ok: true })),
    join: vi.fn(async () => {
      currentStatus = {
        ...makeUnconfiguredStatus(),
        initialized: true,
        vaultId: VAULT_ID,
        deviceId: MAC_ID,
        storeUrl: 'https://sync.example.test',
        joinPhase: 'awaiting_approval',
        pendingSasCode: '731942',
      };
      return { deviceId: MAC_ID, vaultId: VAULT_ID, sasConfirmCode: '731942' };
    }),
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
      spaceIds: ['main', 'writing'],
    })),
    joinConfirm: vi.fn(async () => {
      currentStatus = makeSteadyStatus();
      return { spaceIds: ['main', 'writing'] };
    }),
    approve: vi.fn(async ({ deviceId }) => {
      currentRequests = [];
      return { approved: [deviceId], sasConfirmCode: '849271' };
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
  it('renders onboarding, shows self-host command, handles init retry on failure, and initializes auto-sync', async () => {
    const api = makeFakeApi(makeUnconfiguredStatus());
    vi.mocked(api.init).mockRejectedValueOnce(new Error('Store unreachable'));
    const container = await renderSection(api);

    expect(container.querySelector('[data-devices-onboarding]')).not.toBeNull();
    expect(container.textContent).toContain('kiki sync store serve --data-dir ~/.kiki-sync-store');
    expect(container.textContent).toContain('127.0.0.1:4100');

    const urlInput = container.querySelector<HTMLInputElement>('[data-devices-store-url]')!;
    const labelInput = container.querySelector<HTMLInputElement>('[data-devices-init-label]')!;
    await setInput(urlInput, 'https://sync.example.test');
    await setInput(labelInput, 'Lab Workstation');

    // First attempt fails -> stays on onboarding and allows immediate retry
    await click(container.querySelector('[data-devices-init-submit]')!);
    expect(container.querySelector('[data-devices-onboarding]')).not.toBeNull();
    expect(container.textContent).toContain('Store unreachable');

    // Second attempt succeeds
    await click(container.querySelector('[data-devices-init-submit]')!);
    await flush();

    expect(api.init).toHaveBeenCalledWith({
      storeUrl: 'https://sync.example.test',
      spaceIds: ['main'],
      deviceLabel: 'Lab Workstation',
    });
    expect(container.querySelector('[data-devices-steady]')).not.toBeNull();
  });

  it('walks join flow with server 6-digit sasConfirmCode, persistent joinPhase recovery, spaces preview, and confirm', async () => {
    const api = makeFakeApi(makeUnconfiguredStatus());
    const container = await renderSection(api);

    await click(container.querySelector('[data-devices-onboard-tab="join"]')!);

    const uriInput = container.querySelector<HTMLInputElement>('[data-devices-join-uri]')!;
    const labelInput = container.querySelector<HTMLInputElement>('[data-devices-join-label]')!;
    const joinUri = `kiki-sync://join?vault=${VAULT_ID}&invite=inv00112233&sas=000000&store=https%3A%2F%2Fsync.example.test`;
    await setInput(uriInput, joinUri);
    await setInput(labelInput, 'Travel MacBook');

    await click(container.querySelector('[data-devices-join-submit]')!);
    expect(api.join).toHaveBeenCalledWith({ joinUri, deviceLabel: 'Travel MacBook' });

    // Waiting state displays the real 6-digit sasConfirmCode from server (NOT the invite URI sas param)
    expect(container.querySelector('[data-devices-join-waiting]')).not.toBeNull();
    expect(container.querySelector('[data-devices-join-sas]')?.textContent).toBe('731 942');

    // Once approved, checking status loads first-join preview and displays spaces to join
    vi.mocked(api.joinStatus).mockResolvedValueOnce({ approved: true });
    await click(container.querySelector('[data-devices-join-check]')!);
    await flush();

    expect(api.joinPreview).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-devices-join-preview]')).not.toBeNull();
    expect(container.querySelector('[data-devices-preview-spaces]')?.textContent).toContain('main, writing');
    expect(container.querySelector('[data-devices-preview-bucket="receive"]')?.textContent).toContain('agents/writer.md');
    expect(container.querySelector('[data-devices-preview-bucket="keep-local"]')?.textContent).toContain('skills/local-script/SKILL.md');
    expect(container.querySelector('[data-devices-preview-bucket="conflicts"]')?.textContent).toContain('instructions/global.md');

    await click(container.querySelector('[data-devices-join-confirm]')!);
    await flush();

    expect(api.joinConfirm).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-devices-steady]')).not.toBeNull();
  });

  it('recovers awaiting_approval and awaiting_confirm directly from persisted status.joinPhase across remounts', async () => {
    // 1. Fresh mount while awaiting_approval restores real 6-digit pendingSasCode & supports cancel
    const waitingApi = makeFakeApi({
      ...makeUnconfiguredStatus(),
      initialized: true,
      vaultId: VAULT_ID,
      deviceId: MAC_ID,
      storeUrl: 'https://sync.example.test',
      joinPhase: 'awaiting_approval',
      pendingSasCode: '519284',
    });
    const waitingContainer = await renderSection(waitingApi);
    expect(waitingContainer.querySelector('[data-devices-join-waiting]')).not.toBeNull();
    expect(waitingContainer.querySelector('[data-devices-join-sas]')?.textContent).toBe('519 284');

    await click(waitingContainer.querySelector('[data-devices-join-cancel]')!);
    await flush();
    expect(waitingApi.leave).toHaveBeenCalledTimes(1);
    expect(waitingContainer.querySelector('[data-devices-onboarding]')).not.toBeNull();

    // 2. Fresh mount while awaiting_confirm opens preview immediately without polling
    const confirmApi = makeFakeApi({
      ...makeUnconfiguredStatus(),
      initialized: true,
      vaultId: VAULT_ID,
      deviceId: MAC_ID,
      storeUrl: 'https://sync.example.test',
      joinPhase: 'awaiting_confirm',
      pendingSasCode: '519284',
    });
    const confirmContainer = await renderSection(confirmApi);
    expect(confirmContainer.querySelector('[data-devices-join-preview]')).not.toBeNull();
    expect(confirmContainer.querySelector('[data-devices-preview-spaces]')?.textContent).toContain('main, writing');
    expect(confirmApi.joinPreview).toHaveBeenCalledTimes(1);
  });

  it('renders real 6-digit sasConfirmCode on approver side and never fabricates a code from sasDigest', async () => {
    const api = makeFakeApi(makeSteadyStatus());
    api._setJoinRequests([
      {
        inviteId: 'inv-real',
        sasConfirmCode: '849271',
        sasDigest: 'deadbeef'.repeat(8),
        submittedAt: new Date(Date.now() - 30_000).toISOString(),
        device: {
          deviceId: '4444444444444444dddd',
          label: 'Studio iMac',
          platform: 'darwin',
        },
      },
      {
        inviteId: 'inv-digest-only',
        sasDigest: 'cafebabe'.repeat(8),
        submittedAt: new Date(Date.now() - 20_000).toISOString(),
        device: {
          deviceId: '5555555555555555eeee',
          label: 'Digest-Only Device',
          platform: 'linux',
        },
      },
    ]);
    const container = await renderSection(api);

    expect(container.querySelector('[data-devices-status-badge]')?.getAttribute('data-devices-status-kind')).toBe('synced');
    expect(container.querySelector('[data-devices-needs-new-session]')).not.toBeNull();
    expect(container.querySelector('[data-devices-attention]')).toBeNull();
    expect(container.querySelectorAll('[data-device-row]').length).toBe(3);

    // Real 6-digit sasConfirmCode shown for first request; digest-only request shows NO fabricated SAS badge
    expect(container.querySelector('[data-devices-request-sas="4444444444444444dddd"]')?.textContent).toBe('849 271');
    expect(container.querySelector('[data-devices-request-sas="5555555555555555eeee"]')).toBeNull();
    expect(container.textContent).not.toContain('CAFE');

    // Approve pending join request forwards deviceId + expectedSasCode + expectedInviteId
    await click(container.querySelector('[data-devices-approve="4444444444444444dddd"]')!);
    expect(api.approve).toHaveBeenCalledWith({
      deviceId: '4444444444444444dddd',
      expectedSasCode: '849271',
      expectedInviteId: 'inv-real',
    });

    // Sync now + Pause
    await click(container.querySelector('[data-devices-sync-now]')!);
    expect(api.syncNow).toHaveBeenCalledWith('main');

    await click(container.querySelector('[data-devices-pause-toggle]')!);
    expect(api.pause).toHaveBeenCalledWith('main');

    // Add device invite dialog labels invite.sasCode as an invite challenge code (not the 6-digit post-join SAS)
    await click(container.querySelector('[data-devices-add-trigger]')!);
    await flush();
    const dialog = document.querySelector('[data-devices-invite-dialog]');
    expect(dialog).not.toBeNull();
    expect(dialog?.querySelector('[data-devices-invite-qr]')).not.toBeNull();
    expect(dialog?.querySelector('[data-devices-invite-sas]')?.textContent).toBe('482 915');
    expect(dialog?.textContent).toContain('Invite challenge code');
    await click(dialog!.querySelector('[data-devices-invite-cancel]')!);
    expect(api.cancelInvite).toHaveBeenCalledWith('inv00112233');

    // Expanding a remote device row shows per-space appliedSeq, pendingApplyCount, and lastError
    const dormToggle = container.querySelector(`[data-device-row="${DORM_ID}"] button`)!;
    await click(dormToggle);
    const spaceEntry = container.querySelector(`[data-device-space-entry="${DORM_ID}:main"]`);
    expect(spaceEntry).not.toBeNull();
    expect(spaceEntry?.textContent).toContain('#40');
    expect(spaceEntry?.textContent).toContain('2 pending apply');
    expect(spaceEntry?.textContent).toContain('Waiting for reload');

    // Remove another device with explicit two-consequence confirmation
    await click(container.querySelector(`[data-device-remove="${DORM_ID}"]`)!);
    const confirmBtn = document.querySelector(`[data-device-remove-confirm="${DORM_ID}"]`)!;
    expect(confirmBtn).not.toBeNull();
    await click(confirmBtn);
    expect(api.removeDevice).toHaveBeenCalledWith(DORM_ID);
  });

  it('disables restore_version for initial_divergence and auto-refreshes without claiming success on 409 conflict error', async () => {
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
              remoteRevision: 'rev-remote-99',
              detectedAt: new Date(Date.now() - 60_000).toISOString(),
              state: 'open',
            },
            {
              unitId: 'config:models.toml',
              kind: 'initial_divergence',
              path: 'config/models.toml',
              domain: 'config',
              localPreview: 'default_model = "a"\n',
              remotePreview: 'default_model = "b"\n',
              detectedAt: new Date(Date.now() - 30_000).toISOString(),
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

    // Initial divergence has NO common base -> restore_version button disabled + hint shown
    await click(container.querySelector('[data-device-conflict="config:models.toml"] button')!);
    const noBaseBtn = container.querySelector<HTMLButtonElement>('[data-device-conflict="config:models.toml"] [data-conflict-resolve="restore_version"]')!;
    expect(noBaseBtn.disabled).toBe(true);
    expect(container.querySelector('[data-conflict-no-base-hint="config:models.toml"]')).not.toBeNull();

    // Modify-modify conflict has common base -> enabled; 409 triggers immediate refresh and never claims success
    await click(container.querySelector('[data-device-conflict="agents:reviewer.md"] button')!);
    const diff = container.querySelector('[data-device-conflict-diff="agents:reviewer.md"]');
    expect(diff?.textContent).toContain('model: gpt-5');
    expect(diff?.textContent).toContain('model: gemini-4');
    const baseBtn = container.querySelector<HTMLButtonElement>('[data-device-conflict="agents:reviewer.md"] [data-conflict-resolve="restore_version"]')!;
    expect(baseBtn.disabled).toBe(false);

    const statusCallsBefore = vi.mocked(api.status).mock.calls.length;
    vi.mocked(api.resolveConflict).mockRejectedValueOnce(
      new ApiError({ code: 40901, msg: 'CONCURRENT_UPDATE: remote changed', data: null }),
    );
    await click(container.querySelector('[data-device-conflict="agents:reviewer.md"] [data-conflict-resolve="take_remote"]')!);
    await flush();

    expect(vi.mocked(api.status).mock.calls.length).toBeGreaterThan(statusCallsBefore);
    expect(container.querySelector('[data-device-conflict-diff="agents:reviewer.md"]')).not.toBeNull();
    expect(container.textContent).toContain('refreshed');
    expect(container.textContent).not.toContain('Conflict resolved.');

    // Subsequent valid resolve succeeds and forwards expectedRemoteRevision
    await click(container.querySelector('[data-device-conflict="agents:reviewer.md"] [data-conflict-resolve="take_remote"]')!);
    expect(api.resolveConflict).toHaveBeenLastCalledWith({
      spaceId: 'main',
      unitId: 'agents:reviewer.md',
      resolution: 'take_remote',
      expectedRemoteRevision: 'rev-remote-99',
    });
  });

  it('sends per-kind inverse exception actions, allows ordinary-item availability changes, manages credentials and leave', async () => {
    const api = makeFakeApi(makeSteadyStatus());
    const container = await renderSection(api);

    // 1. Exceptions send real per-kind inverse actions: pinned -> unpin, disabled -> enable, model_override -> restore_follow
    const exceptionsDetails = container.querySelector<HTMLDetailsElement>('[data-devices-exceptions-fold]')!;
    exceptionsDetails.open = true;

    await click(container.querySelector('[data-exception-restore="agents:reviewer.md"]')!);
    expect(api.setException).toHaveBeenNthCalledWith(1, {
      spaceId: 'main',
      unitId: 'agents:reviewer.md',
      action: 'unpin',
    });

    await click(container.querySelector('[data-exception-restore="skills:deprecated/SKILL.md"]')!);
    expect(api.setException).toHaveBeenNthCalledWith(2, {
      spaceId: 'main',
      unitId: 'skills:deprecated/SKILL.md',
      action: 'enable',
    });

    await click(container.querySelector('[data-exception-restore="skills:latex-check/SKILL.md"]')!);
    expect(api.setException).toHaveBeenNthCalledWith(3, {
      spaceId: 'main',
      unitId: 'skills:latex-check/SKILL.md',
      action: 'restore_follow',
    });

    // 2. On-demand enable + ordinary-item availability mode switching
    await click(container.querySelector('[data-on-demand-enable="skills:paper-review/SKILL.md"]')!);
    expect(api.enableOnDemand).toHaveBeenCalledWith({
      spaceId: 'main',
      unitId: 'skills:paper-review/SKILL.md',
    });

    const unitInput = container.querySelector<HTMLInputElement>('[data-devices-availability-unit]')!;
    expect(unitInput.placeholder).toContain('skills:skills/my-skill/SKILL%2Emd');
    await setInput(unitInput, 'skills:skills/my-skill/SKILL%2Emd');
    await click(container.querySelector('[data-devices-availability-submit]')!);
    expect(api.setAvailability).toHaveBeenCalledWith({
      spaceId: 'main',
      unitId: 'skills:skills/my-skill/SKILL%2Emd',
      mode: 'on_demand',
    });

    // 3. Authorized credentials: shows scope drift + granter, never resends stale scopeFingerprint
    const credDetails = container.querySelector<HTMLDetailsElement>('[data-devices-credentials-fold]')!;
    credDetails.open = true;
    expect(container.querySelector('[data-credential-scope-drift="openai_main"]')).not.toBeNull();
    expect(container.querySelector('[data-credential-granter="openai_main"]')?.textContent).toContain('Lab Workstation');
    expect(container.querySelector('[data-credential-scope-drift="anthropic_backup"]')).toBeNull();

    await click(container.querySelector('[data-credential-edit="openai_main"]')!);
    await click(container.querySelector(`[data-credential-grant-device="openai_main:${MAC_ID}"]`)!);
    await click(container.querySelector('[data-credential-grant-save="openai_main"]')!);
    expect(api.grantCredential).toHaveBeenCalledWith({
      credentialId: 'openai_main',
      authorizedDeviceIds: [LAB_ID, DORM_ID, MAC_ID],
      scopeFingerprint: 'sha256:new-scope-2222',
    });

    // Credential without currentScopeFingerprint omits scopeFingerprint so backend recomputes it (never resends stale value)
    await click(container.querySelector('[data-credential-edit="anthropic_backup"]')!);
    await click(container.querySelector(`[data-credential-grant-device="anthropic_backup:${DORM_ID}"]`)!);
    await click(container.querySelector('[data-credential-grant-save="anthropic_backup"]')!);
    expect(api.grantCredential).toHaveBeenLastCalledWith({
      credentialId: 'anthropic_backup',
      authorizedDeviceIds: [LAB_ID, DORM_ID],
    });

    await click(container.querySelector('[data-credential-rotate="openai_main"]')!);
    expect(api.rotateCredential).toHaveBeenCalledWith('openai_main');

    await click(container.querySelector(`[data-credential-revoke="openai_main:${DORM_ID}"]`)!);
    await click(document.querySelector('[data-credential-revoke-confirm]')!);
    expect(api.revokeCredential).toHaveBeenCalledWith({
      credentialId: 'openai_main',
      deviceId: DORM_ID,
    });

    // 4. Portable memory toggle & leave sync
    const memoryFold = container.querySelector<HTMLDetailsElement>('[data-devices-space-memory-fold]')!;
    memoryFold.open = true;
    await click(container.querySelector('[data-devices-memory-toggle]')!);
    expect(api.setMemoryLane).toHaveBeenCalledWith({ spaceId: 'main', enabled: true });

    await click(container.querySelector('[data-devices-leave]')!);
    await click(document.querySelector('[data-devices-leave-confirm]')!);
    expect(api.leave).toHaveBeenCalledTimes(1);
  });

  it('never reports green synced when appliedSeq lags remoteHeadSeq, uploads are pending, lastError is set, or spaces are empty', async () => {
    const base = makeSteadyStatus();

    // Case A: appliedSeq < remoteHeadSeq -> pending (NOT synced) + pending apply counter visible
    const lagging = await renderSection(makeFakeApi({
      ...base,
      spaces: [{ ...base.spaces[0]!, appliedSeq: 40, remoteHeadSeq: 45 }],
    }));
    expect(lagging.querySelector('[data-devices-status-badge]')?.getAttribute('data-devices-status-kind')).toBe('pending');
    expect(lagging.querySelector('[data-devices-pending-apply]')?.textContent).toContain('5');

    // Case B: lastError present -> error (NOT synced) + error text visible
    const errored = await renderSection(makeFakeApi({
      ...base,
      spaces: [{ ...base.spaces[0]!, lastError: 'SYNC_FAILED: upstream store unreachable' }],
    }));
    expect(errored.querySelector('[data-devices-status-badge]')?.getAttribute('data-devices-status-kind')).toBe('error');
    expect(errored.querySelector('[data-devices-space-error]')?.textContent).toContain('upstream store unreachable');

    // Case C: pendingUploadCount > 0 -> pending (NOT synced)
    const uploading = await renderSection(makeFakeApi({
      ...base,
      spaces: [{ ...base.spaces[0]!, pendingUploadCount: 2 }],
    }));
    expect(uploading.querySelector('[data-devices-status-badge]')?.getAttribute('data-devices-status-kind')).toBe('pending');

    // Case D: spaces empty while joinPhase='joined' -> waiting (NOT synced)
    const noSpaces = await renderSection(makeFakeApi({
      ...base,
      spaces: [],
    }));
    expect(noSpaces.querySelector('[data-devices-status-badge]')?.getAttribute('data-devices-status-kind')).toBe('waiting');

    // Case E: status.running === false -> waiting (NOT green synced)
    const notRunning = await renderSection(makeFakeApi({
      ...base,
      running: false,
    }));
    expect(notRunning.querySelector('[data-devices-status-badge]')?.getAttribute('data-devices-status-kind')).toBe('waiting');
  });
});
