import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { IConfigService, ISessionManager } from '@kiki/agent-core-v2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExternalDelegationSeatManager } from '../src/mcp/externalDelegationSeats';

const mocks = vi.hoisted(() => ({
  provision: vi.fn(),
  acquire: vi.fn(),
  release: vi.fn(),
  documents: new Map<string, {
    version: 2;
    ownership: 'dedicated';
    principalId: string;
    delegationToken: string;
  }>(),
}));

vi.mock('../src/mcp/externalDelegationAuthority', () => ({
  ensureExternalDelegationSeatSession: mocks.provision,
}));

let homeDir: string;
let workspace: string;
let configValues: Record<string, unknown>;

function seedLegacySeat(input: { readonly principal: string; readonly mode: string }) {
  const sessionId = `session_seat_legacy_${input.principal}`;
  mkdirSync(join(homeDir, 'server'), { recursive: true });
  writeFileSync(
    join(homeDir, 'server', 'external-delegation-seats.json'),
    JSON.stringify({
      version: 2,
      seats: [{
        seatId: `seat_legacy_${input.principal}`,
        sessionId,
        principal: input.principal,
        workspace,
        mode: input.mode,
        createdAt: 1,
        updatedAt: 1,
      }],
    }),
  );
  mocks.documents.set(sessionId, {
    version: 2,
    ownership: 'dedicated',
    principalId: input.principal,
    delegationToken: `token-${input.principal}`,
  });
}

function createCore() {
  return {
    accessor: {
      get: (id: unknown) => {
        if (id === ISessionManager) return { acquire: mocks.acquire };
        if (id === IConfigService) return { get: (domain: string) => configValues[domain] };
        return undefined;
      },
    },
  } as never;
}

beforeEach(() => {
  homeDir = realpathSync(mkdtempSync(join(tmpdir(), 'kiki-seat-home-')));
  workspace = realpathSync(mkdtempSync(join(tmpdir(), 'kiki-seat-workspace-')));
  configValues = {};
  mocks.documents.clear();
  mocks.provision.mockImplementation(async (_core, input) => {
    mocks.documents.set(input.sessionId, {
      version: 2,
      ownership: 'dedicated',
      principalId: input.principalId,
      delegationToken: input.delegationToken,
    });
    return {
      workspacePath: input.workspacePath,
      profileName: input.profileName,
      modelAlias: input.modelAlias ?? 'default-model',
      thinkingEffort: input.thinkingEffort ?? 'medium',
      permissionMode: input.permissionMode,
    };
  });
  mocks.acquire.mockImplementation(async (sessionId) => ({
    handle: {
      accessor: {
        get: () => ({
          read: async () => mocks.documents.get(sessionId),
          revoke: async () => { mocks.documents.delete(sessionId); },
        }),
      },
    },
    dispose: mocks.release,
  }));
});

afterEach(() => {
  rmSync(homeDir, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe('ExternalDelegationSeatManager', () => {
  it('creates, persists, reuses, resolves, and revokes a seat', async () => {
    const onWorkspaceServed = vi.fn();
    const core = createCore();
    const manager = new ExternalDelegationSeatManager(core, homeDir, onWorkspaceServed);

    const first = await manager.create({ workspace, principal: 'cursor', mode: 'auto' });
    const second = await manager.create({
      workspace,
      principal: 'cursor',
      mode: 'yolo',
      model: 'model-b',
      thinking: 'high',
    });

    expect(second).toMatchObject({
      seatId: first.seatId,
      sessionId: first.sessionId,
      delegationToken: first.delegationToken,
      principal: 'cursor',
      mode: 'yolo',
      model: 'model-b',
      thinking: 'high',
    });
    const listed = await manager.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).not.toHaveProperty('delegationToken');
    expect(await manager.resolve(first.sessionId, first.delegationToken)).toEqual({
      seatId: first.seatId,
      principalId: 'cursor',
      sessionId: first.sessionId,
      workspacePath: workspace,
    });
    expect(await manager.resolveBearer(first.delegationToken)).toEqual({
      seatId: first.seatId,
      principalId: 'cursor',
      sessionId: first.sessionId,
      delegationToken: first.delegationToken,
      workspacePath: workspace,
    });
    expect(await manager.resolve(first.sessionId, `${first.delegationToken}x`)).toBeUndefined();
    expect(await manager.resolveBearer(`${first.delegationToken}x`)).toBeUndefined();
    expect(onWorkspaceServed).toHaveBeenCalledTimes(2);

    const restored = new ExternalDelegationSeatManager(core, homeDir, vi.fn());
    expect(await restored.list()).toHaveLength(1);
    expect(await restored.revoke(first.seatId)).toMatchObject({ seatId: first.seatId });
    expect(await restored.resolve(first.sessionId, first.delegationToken)).toBeUndefined();
    expect(mocks.acquire.mock.calls.length).toBe(mocks.release.mock.calls.length);
  });

  it('binds the seat main agent to a profile once and refuses to change it', async () => {
    const core = createCore();
    const manager = new ExternalDelegationSeatManager(core, homeDir, vi.fn());

    const first = await manager.create({ workspace, principal: 'integration', mode: 'auto', profile: 'locked-down' });
    expect(mocks.provision).toHaveBeenLastCalledWith(core, expect.objectContaining({ profileName: 'locked-down' }));
    expect(first).toMatchObject({ profile: 'locked-down' });
    expect(await manager.list()).toEqual([expect.objectContaining({ profile: 'locked-down' })]);

    const reused = await manager.create({ workspace, principal: 'integration' });
    expect(reused).toMatchObject({ seatId: first.seatId, profile: 'locked-down' });
    expect(mocks.provision).toHaveBeenLastCalledWith(core, expect.objectContaining({ profileName: 'locked-down' }));
    await expect(manager.create({ workspace, principal: 'integration', profile: 'other' }))
      .rejects.toThrow('External delegation seat main agent profile cannot change.');
  });

  it('lets a kiki-cli seat inherit the host default permission mode and re-resolve on reuse', async () => {
    configValues['defaultPermissionMode'] = 'yolo';
    const core = createCore();
    const manager = new ExternalDelegationSeatManager(core, homeDir, vi.fn());

    const first = await manager.create({ workspace, principal: 'kiki-cli' });
    expect(first).toMatchObject({ mode: 'yolo', modeSource: 'inherited' });
    expect(mocks.provision).toHaveBeenLastCalledWith(core, expect.objectContaining({ permissionMode: 'yolo' }));

    configValues['defaultPermissionMode'] = 'review';
    const reused = await manager.create({ workspace, principal: 'kiki-cli' });
    expect(reused).toMatchObject({ seatId: first.seatId, mode: 'review', modeSource: 'inherited' });
    expect(mocks.provision).toHaveBeenLastCalledWith(core, expect.objectContaining({ permissionMode: 'review' }));

    delete configValues['defaultPermissionMode'];
    const fallback = await manager.create({ workspace, principal: 'kiki-cli' });
    expect(fallback).toMatchObject({ mode: 'manual', modeSource: 'inherited' });
  });

  it('keeps third-party principals fail-closed manual when the mode is omitted', async () => {
    configValues['defaultPermissionMode'] = 'yolo';
    const core = createCore();
    const manager = new ExternalDelegationSeatManager(core, homeDir, vi.fn());

    const seat = await manager.create({ workspace, principal: 'cursor' });
    expect(seat).toMatchObject({ mode: 'manual', modeSource: 'inherited' });
    expect(mocks.provision).toHaveBeenLastCalledWith(core, expect.objectContaining({ permissionMode: 'manual' }));
  });

  it('pins an explicit mode across reuse even when the host default differs', async () => {
    configValues['defaultPermissionMode'] = 'yolo';
    const core = createCore();
    const manager = new ExternalDelegationSeatManager(core, homeDir, vi.fn());

    const first = await manager.create({ workspace, principal: 'kiki-cli', mode: 'manual' });
    expect(first).toMatchObject({ mode: 'manual', modeSource: 'explicit' });

    configValues['defaultPermissionMode'] = 'review';
    const reused = await manager.create({ workspace, principal: 'kiki-cli' });
    expect(reused).toMatchObject({ mode: 'manual', modeSource: 'explicit' });
    expect(mocks.provision).toHaveBeenLastCalledWith(core, expect.objectContaining({ permissionMode: 'manual' }));
  });

  it('self-heals a legacy kiki-cli seat to the inherited host default', async () => {
    seedLegacySeat({ principal: 'kiki-cli', mode: 'manual' });
    configValues['defaultPermissionMode'] = 'auto';
    const core = createCore();
    const manager = new ExternalDelegationSeatManager(core, homeDir, vi.fn());

    const healed = await manager.create({ workspace, principal: 'kiki-cli' });
    expect(healed).toMatchObject({ mode: 'auto', modeSource: 'inherited' });
    expect(mocks.provision).toHaveBeenLastCalledWith(core, expect.objectContaining({ permissionMode: 'auto' }));
  });

  it('freezes a legacy third-party seat at its stored mode', async () => {
    seedLegacySeat({ principal: 'cursor', mode: 'auto' });
    configValues['defaultPermissionMode'] = 'yolo';
    const core = createCore();
    const manager = new ExternalDelegationSeatManager(core, homeDir, vi.fn());

    const reused = await manager.create({ workspace, principal: 'cursor' });
    expect(reused).toMatchObject({ mode: 'auto', modeSource: 'explicit' });
    expect(mocks.provision).toHaveBeenLastCalledWith(core, expect.objectContaining({ permissionMode: 'auto' }));
  });

  it('finds an existing seat with its true token without provisioning or touching the catalog', async () => {
    const onWorkspaceServed = vi.fn();
    const core = createCore();
    const manager = new ExternalDelegationSeatManager(core, homeDir, onWorkspaceServed);
    const first = await manager.create({ workspace, principal: 'cursor', mode: 'auto' });
    const catalogPath = join(homeDir, 'server', 'external-delegation-seats.json');
    const before = readFileSync(catalogPath, 'utf8');
    mocks.provision.mockClear();
    mocks.acquire.mockClear();
    mocks.release.mockClear();

    const found = await manager.find({ workspace, principal: 'cursor' });

    expect(found).toMatchObject({
      seatId: first.seatId,
      sessionId: first.sessionId,
      delegationToken: first.delegationToken,
      principal: first.principal,
      workspace: first.workspace,
      updatedAt: first.updatedAt,
    });
    expect(found?.delegationToken).toBe(first.delegationToken);
    expect(found?.seatId).toBe(first.seatId);
    expect(readFileSync(catalogPath, 'utf8')).toBe(before);
    expect(mocks.provision).not.toHaveBeenCalled();
    expect(onWorkspaceServed).toHaveBeenCalledOnce();
    expect(mocks.acquire).toHaveBeenCalledOnce();
    expect(mocks.release).toHaveBeenCalledOnce();
    await expect(manager.find({ workspace, principal: 'missing' })).resolves.toBeUndefined();

    mocks.documents.delete(first.sessionId);
    await expect(manager.find({ workspace, principal: 'cursor' })).rejects.toThrow('External delegation seat provision is unavailable.');
  });
});
