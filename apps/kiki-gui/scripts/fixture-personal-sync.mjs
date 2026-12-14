/**
 * Fixture stand-in for personal auto-sync routes (packages/kap-server/src/routes/personalSync.ts).
 * Matches @kiki/protocol PersonalSyncStatus / PersonalSyncFacade Wave 3 R1 contracts exactly.
 * Switch presets via POST /__control { action: 'personal_sync_set', mode }.
 */

const VAULT_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const DEV_WIN = '11223344556677889900aabbccddeeff';
const DEV_MBP = '223344556677889900aabbccddeeff11';
const DEV_LAB = '3344556677889900aabbccddeeff1122';
const DEV_NEW = '44556677889900aabbccddeeff112233';

function isoMinutesAgo(minutes) {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

function makeDevices() {
  return [
    {
      deviceId: DEV_WIN,
      label: '工作室台式机 · Windows 11',
      platform: 'win32',
      self: true,
      lastSyncedAt: isoMinutesAgo(1),
      online: true,
      state: 'active',
    },
    {
      deviceId: DEV_MBP,
      label: 'MacBook Pro 14（随身开发）',
      platform: 'darwin',
      self: false,
      lastSyncedAt: isoMinutesAgo(4),
      online: true,
      state: 'active',
      spaces: {
        main: { appliedSeq: 418, remoteHeadSeq: 418, pendingApplyCount: 0, lastSyncedAt: isoMinutesAgo(4) },
      },
    },
    {
      deviceId: DEV_LAB,
      label: '实验室计算节点 · Ubuntu 24.04',
      platform: 'linux',
      self: false,
      lastSyncedAt: isoMinutesAgo(135),
      online: false,
      state: 'active',
      spaces: {
        main: {
          appliedSeq: 414,
          remoteHeadSeq: 418,
          pendingApplyCount: 4,
          lastError: '超过 2 小时未上报',
        },
      },
    },
  ];
}

function makeCredentials() {
  return [
    {
      credentialId: 'openai_main',
      authorizedDeviceIds: [DEV_WIN, DEV_MBP],
      scopeFingerprint: 'sha256:9a4e1c20b7f8',
      currentScopeFingerprint: 'sha256:7f2c4e18d0a3',
      granterDeviceId: DEV_WIN,
      revision: 'rev-3',
      updatedAt: isoMinutesAgo(180),
    },
    {
      credentialId: 'github_readonly',
      authorizedDeviceIds: [DEV_WIN, DEV_MBP, DEV_LAB],
      scopeFingerprint: 'sha256:5c10d3f2a914',
      currentScopeFingerprint: 'sha256:5c10d3f2a914',
      granterDeviceId: DEV_WIN,
      revision: 'rev-1',
      updatedAt: isoMinutesAgo(1440),
    },
  ];
}

function makeBaseSpace(overrides = {}) {
  return {
    spaceId: 'main',
    joined: true,
    paused: false,
    savedLocally: true,
    pendingUploadCount: 0,
    uploadedSeq: 418,
    appliedSeq: 418,
    remoteHeadSeq: 418,
    lastSyncedAt: isoMinutesAgo(2),
    needsNewSession: false,
    localExceptionCount: 3,
    localExceptions: [
      {
        unitId: 'skill:internal-deploy',
        kind: 'pinned',
        path: 'skills/internal-deploy/SKILL.md',
        at: isoMinutesAgo(420),
      },
      {
        unitId: 'skill:legacy-lint',
        kind: 'disabled',
        path: 'skills/legacy-lint/SKILL.md',
        at: isoMinutesAgo(190),
      },
      {
        unitId: 'agent:reviewer',
        kind: 'model_override',
        path: 'agents/reviewer.md',
        at: isoMinutesAgo(75),
      },
    ],
    onDemandCatalog: [
      {
        unitId: 'skill:blender-studio',
        path: 'skills/blender-studio/SKILL.md',
        domain: 'skills',
        enabled: false,
      },
      {
        unitId: 'plugin:kiki-gpu-telemetry',
        path: 'plugins/kiki-gpu-telemetry/plugin.json',
        domain: 'plugins',
        enabled: true,
      },
    ],
    unresolvedConflicts: [],
    missingDependencies: [],
    externalAssets: [],
    localInvalid: [],
    includePortableMemories: true,
    onDemandCatalogCount: 1,
    ...overrides,
  };
}

function buildPreset(mode) {
  if (mode === 'onboarding') {
    return {
      status: {
        initialized: false,
        joinPhase: 'uninitialized',
        running: false,
        devices: [],
        spaces: [],
        credentialShares: [],
      },
      joinRequests: [],
      joinApproved: false,
      joinPreview: { toReceive: [], toKeepLocal: [], conflicts: [], spaceIds: [] },
      activeInvite: null,
    };
  }

  if (mode === 'awaiting_approval') {
    return {
      status: {
        vaultId: VAULT_ID,
        storeUrl: 'https://sync.example.test',
        deviceId: DEV_NEW,
        initialized: true,
        joinPhase: 'awaiting_approval',
        pendingSasCode: '612904',
        running: false,
        devices: [],
        spaces: [],
        credentialShares: [],
      },
      joinRequests: [],
      joinApproved: false,
      joinPreview: { toReceive: [], toKeepLocal: [], conflicts: [], spaceIds: [] },
      activeInvite: null,
    };
  }

  if (mode === 'pending_join') {
    return {
      status: {
        vaultId: VAULT_ID,
        storeUrl: 'https://sync.example.test',
        deviceId: DEV_NEW,
        initialized: true,
        joinPhase: 'awaiting_confirm',
        pendingSasCode: '612904',
        running: false,
        devices: [],
        spaces: [],
        credentialShares: [],
      },
      joinRequests: [],
      joinApproved: true,
      joinPreview: {
        spaceIds: ['main', 'writing'],
        toReceive: [
          { unitId: 'doc:agents-md', path: 'AGENTS.md', domain: 'instructions' },
          { unitId: 'skill:web-craft', path: 'skills/web-craft/SKILL.md', domain: 'skills' },
          { unitId: 'persona:reviewer', path: 'personas/reviewer.md', domain: 'personas' },
        ],
        toKeepLocal: [
          { unitId: 'cfg:local-gpu', path: 'config/local-gpu.toml', domain: 'config' },
        ],
        conflicts: [
          {
            unitId: 'cfg:models-toml',
            kind: 'initial_divergence',
            path: 'config/models.toml',
            domain: 'config',
            localSummary: '本机 24 行，最近修改于 10 分钟前',
            remoteSummary: '云端 28 行，来自 MacBook Pro 14',
            localPreview: 'default_model = "gpt-5.2"\nmax_concurrency = 4\n',
            remotePreview: 'default_model = "gemini-4-neon"\nmax_concurrency = 6\n',
            detectedAt: isoMinutesAgo(1),
            state: 'open',
          },
        ],
      },
      activeInvite: null,
    };
  }

  if (mode === 'attention') {
    return {
      status: {
        vaultId: VAULT_ID,
        storeUrl: 'https://sync.example.test',
        deviceId: DEV_WIN,
        initialized: true,
        joinPhase: 'joined',
        confirmedSpaces: ['main'],
        running: true,
        devices: makeDevices(),
        credentialShares: makeCredentials(),
        spaces: [
          makeBaseSpace({
            uploadedSeq: 420,
            appliedSeq: 420,
            remoteHeadSeq: 423,
            pendingUploadCount: 3,
            needsNewSession: true,
            lastSyncedAt: isoMinutesAgo(14),
            unresolvedConflicts: [
              {
                unitId: 'doc:agents-md',
                kind: 'modify_modify',
                path: 'AGENTS.md',
                domain: 'instructions',
                localSummary: '本机修改了并发上限与调试端口说明',
                remoteSummary: 'MacBook Pro 14 新增了视觉验收规则并调整并发上限',
                localPreview: [
                  '# 工作区规则',
                  '- 默认测试并发：4 线程',
                  '- 提交前必须跑 typecheck 与核心单测',
                  '- 本地调试端口固定使用 58627',
                ].join('\n'),
                remotePreview: [
                  '# 工作区规则',
                  '- 默认测试并发：6 线程（适配 M4 Max）',
                  '- 提交前必须跑 typecheck、核心单测与视觉验收',
                  '- 本地调试端口固定使用 58627',
                ].join('\n'),
                remoteRevision: 'rev-423-agents',
                detectedAt: isoMinutesAgo(11),
                state: 'open',
              },
              {
                unitId: 'cfg:models-toml',
                kind: 'initial_divergence',
                path: 'config/models.toml',
                domain: 'config',
                localPreview: 'default_model = "gpt-5.2"\nmax_concurrency = 4\n',
                remotePreview: 'default_model = "gemini-4-neon"\nmax_concurrency = 6\n',
                detectedAt: isoMinutesAgo(27),
                state: 'open',
              },
            ],
            localInvalid: [
              {
                path: 'config/broken-routes.toml',
                reason: '第 42 行 TOML 语法无效：缺少右引号（已跳过上传，修复后自动恢复）',
              },
            ],
            externalAssets: [
              {
                assetId: 'asset-vision-weights',
                unitId: 'plugin:vision-weights',
                sha256: 'a'.repeat(64),
                sizeBytes: 40_265_318,
                sourceHint: 'plugins/vision-weights/checkpoint-fp16.bin',
                platforms: ['win32', 'linux'],
                availableOnDevice: true,
                reason: '超过 16 MB 同步上限，仅保留在本机目录',
              },
            ],
          }),
        ],
      },
      joinRequests: [
        {
          vaultId: VAULT_ID,
          inviteId: 'inv-pending-01',
          device: {
            deviceId: DEV_NEW,
            label: '宿舍备用本 · Fedora 42',
            platform: 'linux',
          },
          sasConfirmCode: '849271',
          submittedAt: isoMinutesAgo(2),
          status: 'pending',
        },
      ],
      joinApproved: false,
      joinPreview: { toReceive: [], toKeepLocal: [], conflicts: [], spaceIds: [] },
      activeInvite: null,
    };
  }

  return {
    status: {
      vaultId: VAULT_ID,
      storeUrl: 'https://sync.example.test',
      deviceId: DEV_WIN,
      initialized: true,
      joinPhase: 'joined',
      confirmedSpaces: ['main'],
      running: true,
      devices: makeDevices(),
      credentialShares: makeCredentials(),
      spaces: [makeBaseSpace()],
    },
    joinRequests: [],
    joinApproved: false,
    joinPreview: { toReceive: [], toKeepLocal: [], conflicts: [], spaceIds: [] },
    activeInvite: null,
  };
}

function ensureState(server) {
  if (server.personalSync === undefined) {
    server.personalSync = buildPreset('steady');
  }
  return server.personalSync;
}

export function resetPersonalSync(server, data) {
  const mode = typeof data?.personalSyncMode === 'string' ? data.personalSyncMode : 'steady';
  server.personalSync = buildPreset(mode);
}

export function handlePersonalSyncControl(server, body, res) {
  const mode = typeof body.mode === 'string' ? body.mode : 'steady';
  server.personalSync = buildPreset(mode);
  return server.envelope(res, { mode, initialized: server.personalSync.status.initialized });
}

export function handlePersonalSync(server, res, path, method, body) {
  if (!path.startsWith('/personal-sync')) return false;
  const state = ensureState(server);

  if (path === '/personal-sync/status' && method === 'GET') {
    return server.envelope(res, state.status), true;
  }
  if (path === '/personal-sync/devices' && method === 'GET') {
    return server.envelope(res, { devices: state.status.devices, snapshots: [] }), true;
  }
  if (path === '/personal-sync/invites/requests' && method === 'GET') {
    return server.envelope(res, { requests: state.joinRequests }), true;
  }
  if (path === '/personal-sync/credentials' && method === 'GET') {
    return server.envelope(res, { shares: state.status.credentialShares }), true;
  }

  if (path === '/personal-sync/init' && method === 'POST') {
    const next = buildPreset('steady');
    if (typeof body?.storeUrl === 'string' && body.storeUrl.trim()) next.status.storeUrl = body.storeUrl.trim();
    if (typeof body?.deviceLabel === 'string' && body.deviceLabel.trim()) {
      next.status.devices[0].label = body.deviceLabel.trim();
    }
    server.personalSync = next;
    return server.envelope(res, { vaultId: next.status.vaultId, deviceId: next.status.deviceId }), true;
  }

  if (path === '/personal-sync/invites' && method === 'POST') {
    const invite = {
      inviteId: 'inv-live-8492',
      vaultId: state.status.vaultId ?? VAULT_ID,
      sasCode: '482915',
      joinUri: `kiki-sync://join?vault=${VAULT_ID}&invite=inv-live-8492&sas=482915&store=https%3A%2F%2Fsync.example.test`,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      status: 'pending',
    };
    state.activeInvite = invite;
    return server.envelope(res, invite), true;
  }

  if (path === '/personal-sync/invites/cancel' && method === 'POST') {
    state.activeInvite = null;
    return server.envelope(res, { ok: true }), true;
  }

  if (path === '/personal-sync/approve' && method === 'POST') {
    const deviceId = body?.deviceId;
    const matched = state.joinRequests.filter((item) => item.device.deviceId === deviceId);
    const approvedIds = [];
    let sasConfirmCode;
    for (const reqItem of matched) {
      approvedIds.push(reqItem.device.deviceId);
      sasConfirmCode = reqItem.sasConfirmCode;
      state.status.devices.push({
        deviceId: reqItem.device.deviceId,
        label: reqItem.device.label,
        platform: reqItem.device.platform,
        self: false,
        lastSyncedAt: new Date().toISOString(),
        online: true,
        state: 'active',
      });
    }
    state.joinRequests = state.joinRequests.filter((item) => !approvedIds.includes(item.device.deviceId));
    return server.envelope(res, { approved: approvedIds, ...(sasConfirmCode ? { sasConfirmCode } : {}) }), true;
  }

  if (path === '/personal-sync/join' && method === 'POST') {
    server.personalSync = buildPreset('awaiting_approval');
    return server.envelope(res, { deviceId: DEV_NEW, vaultId: VAULT_ID, sasConfirmCode: '612904' }), true;
  }

  if (path === '/personal-sync/join/status' && method === 'POST') {
    return server.envelope(res, { approved: Boolean(state.joinApproved) }), true;
  }

  if (path === '/personal-sync/join/preview' && method === 'POST') {
    return server.envelope(res, state.joinPreview), true;
  }

  if (path === '/personal-sync/join/confirm' && method === 'POST') {
    server.personalSync = buildPreset('steady');
    return server.envelope(res, { spaceIds: ['main', 'writing'] }), true;
  }

  if (path === '/personal-sync/syncNow' && method === 'POST') {
    for (const sp of state.status.spaces) {
      sp.lastSyncedAt = new Date().toISOString();
      sp.pendingUploadCount = 0;
      sp.remoteHeadSeq += 1;
      sp.uploadedSeq = sp.remoteHeadSeq;
      sp.appliedSeq = sp.remoteHeadSeq;
    }
    return server.envelope(res, { ok: true }), true;
  }

  if (path === '/personal-sync/pause' && method === 'POST') {
    for (const sp of state.status.spaces) {
      if (!body?.spaceId || sp.spaceId === body.spaceId) sp.paused = true;
    }
    return server.envelope(res, { ok: true }), true;
  }

  if (path === '/personal-sync/resume' && method === 'POST') {
    for (const sp of state.status.spaces) {
      if (!body?.spaceId || sp.spaceId === body.spaceId) sp.paused = false;
    }
    return server.envelope(res, { ok: true }), true;
  }

  if (path === '/personal-sync/devices/remove' && method === 'POST') {
    state.status.devices = state.status.devices.filter((d) => d.deviceId !== body?.deviceId);
    return server.envelope(res, { ok: true }), true;
  }

  if (path === '/personal-sync/leave' && method === 'POST') {
    server.personalSync = buildPreset('onboarding');
    return server.envelope(res, { ok: true }), true;
  }

  if (path === '/personal-sync/conflicts/resolve' && method === 'POST') {
    for (const sp of state.status.spaces) {
      if (body?.spaceId && sp.spaceId !== body.spaceId) continue;
      sp.unresolvedConflicts = sp.unresolvedConflicts.filter((c) => c.unitId !== body?.unitId);
    }
    return server.envelope(res, { ok: true }), true;
  }

  if (path === '/personal-sync/exceptions' && method === 'POST') {
    for (const sp of state.status.spaces) {
      if (body?.spaceId && sp.spaceId !== body.spaceId) continue;
      if (body?.action === 'unpin' || body?.action === 'enable' || body?.action === 'restore_follow') {
        sp.localExceptions = (sp.localExceptions ?? []).filter((e) => e.unitId !== body?.unitId);
        sp.localExceptionCount = sp.localExceptions.length;
      }
    }
    return server.envelope(res, { ok: true }), true;
  }

  if (path === '/personal-sync/on-demand/enable' && method === 'POST') {
    for (const sp of state.status.spaces) {
      if (body?.spaceId && sp.spaceId !== body.spaceId) continue;
      for (const item of sp.onDemandCatalog ?? []) {
        if (item.unitId === body?.unitId) item.enabled = true;
      }
    }
    return server.envelope(res, { ok: true }), true;
  }

  if (path === '/personal-sync/availability' && method === 'POST') {
    for (const sp of state.status.spaces) {
      if (body?.spaceId && sp.spaceId !== body.spaceId) continue;
      if (body?.mode === 'on_demand' && typeof body?.unitId === 'string') {
        const exists = (sp.onDemandCatalog ?? []).some((item) => item.unitId === body.unitId);
        if (!exists) {
          sp.onDemandCatalog = [
            ...(sp.onDemandCatalog ?? []),
            { unitId: body.unitId, path: body.unitId, domain: 'skills', enabled: false },
          ];
        }
      }
    }
    return server.envelope(res, { ok: true }), true;
  }

  if (path === '/personal-sync/memory-lane' && method === 'POST') {
    for (const sp of state.status.spaces) {
      if (!body?.spaceId || sp.spaceId === body.spaceId) sp.includePortableMemories = Boolean(body?.enabled);
    }
    return server.envelope(res, { ok: true }), true;
  }

  if (path === '/personal-sync/credentials/grant' && method === 'POST') {
    const existing = state.status.credentialShares.find((c) => c.credentialId === body?.credentialId);
    if (existing) {
      existing.authorizedDeviceIds = Array.isArray(body?.authorizedDeviceIds)
        ? body.authorizedDeviceIds
        : existing.authorizedDeviceIds;
    } else if (typeof body?.credentialId === 'string') {
      state.status.credentialShares.push({
        credentialId: body.credentialId,
        authorizedDeviceIds: Array.isArray(body?.authorizedDeviceIds) ? body.authorizedDeviceIds : [],
        scopeFingerprint: body?.scopeFingerprint ?? 'sha256:custom',
        revision: 'rev-1',
        updatedAt: new Date().toISOString(),
      });
    }
    return server.envelope(res, { ok: true }), true;
  }

  if (path === '/personal-sync/credentials/revoke' && method === 'POST') {
    const existing = state.status.credentialShares.find((c) => c.credentialId === body?.credentialId);
    if (existing && typeof body?.deviceId === 'string') {
      existing.authorizedDeviceIds = existing.authorizedDeviceIds.filter((id) => id !== body.deviceId);
    }
    return server.envelope(res, { ok: true }), true;
  }

  if (path === '/personal-sync/credentials/rotate' && method === 'POST') {
    const existing = state.status.credentialShares.find((c) => c.credentialId === body?.credentialId);
    if (existing) {
      const nextNum = Number(String(existing.revision ?? 'rev-1').replace(/\D+/g, '')) + 1;
      existing.revision = `rev-${nextNum}`;
      existing.updatedAt = new Date().toISOString();
    }
    return server.envelope(res, { ok: true }), true;
  }

  return server.envelope(res, null, 40404, `fixture: unknown personal-sync route ${path}`), true;
}
