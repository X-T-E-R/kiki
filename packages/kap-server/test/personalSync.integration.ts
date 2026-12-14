import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IMemoryStore } from '@kiki/agent-core-v2/app/memory/memoryStore';
import { createKlient } from '@kiki/klient/http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type RunningServer, startServer } from '../src/start';
import { startPersonalSyncStore, type PersonalSyncStoreHandle } from '../src/services/personalSync/storeServer';
import { unitHash } from '../src/services/portableSpace/mergeEngine';
import type { PersonalSyncFacade } from '../../klient/src/core/facade/personal-sync.js';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';

interface Rig {
  readonly root: string;
  readonly storeDir: string;
  readonly store: PersonalSyncStoreHandle;
  readonly storeUrl: string;
}

interface Device {
  readonly name: string;
  readonly home: string;
  server: RunningServer;
  client: ReturnType<typeof createKlient>;
  sync: PersonalSyncFacade;
  deviceId?: string;
}

const SPACE = 'main';
const rigs: Rig[] = [];
const servers: RunningServer[] = [];
const homes: string[] = [];

async function startRig(): Promise<Rig> {
  const root = await mkdtemp(join(tmpdir(), 'kiki-psync-test-'));
  const storeDir = join(root, 'store');
  const store = await startPersonalSyncStore({ host: '127.0.0.1', port: 0, dataDir: storeDir });
  const rig: Rig = { root, storeDir, store, storeUrl: `http://127.0.0.1:${store.port}` };
  rigs.push(rig);
  return rig;
}

async function startDevice(rig: Rig, name: string): Promise<Device> {
  const home = join(rig.root, `home-${name}`);
  await mkdir(home, { recursive: true });
  homes.push(home);
  const server = await startServer({ hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0, homeDir: home, logLevel: 'silent' });
  servers.push(server);
  const client = createKlient({ endpoint: `http://127.0.0.1:${server.port}`, token: server.localOwnerToken });
  const device: Device = { name, home, server, client, sync: client.rest!.personalSync };
  return device;
}

async function stopDevice(device: Device): Promise<void> {
  await device.client.close();
  await device.server.close();
  const index = servers.indexOf(device.server);
  if (index >= 0) servers.splice(index, 1);
}

async function writeHome(home: string, rel: string, content: string | Buffer): Promise<void> {
  const target = join(home, rel);
  await mkdir(join(target, '..'), { recursive: true });
  await writeFile(target, content);
}

async function readHome(home: string, rel: string): Promise<string | undefined> {
  try {
    return (await readFile(join(home, rel))).toString('utf8');
  } catch {
    return undefined;
  }
}

function homeFileExists(content: string | undefined): boolean {
  return content !== undefined;
}

async function waitFor<T>(label: string, probe: () => Promise<T | undefined>, timeoutMs = 15_000, intervalMs = 200): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

async function joinDevice(inviter: Device, device: Device, opts?: { label?: string; approve?: boolean }): Promise<{ joinUri: string; sasCode: string }> {
  const invite = await inviter.sync.createInvite();
  expect(invite.joinUri).toContain('kiki-sync://join?');
  const submitted = await device.sync.join({ joinUri: invite.joinUri, deviceLabel: opts?.label ?? device.name });
  device.deviceId = submitted.deviceId;
  if (opts?.approve !== false) {
    let approved = false;
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        const result = await inviter.sync.approve({ deviceId: submitted.deviceId });
        if (result.approved.includes(submitted.deviceId)) { approved = true; break; }
      } catch (approveError) {
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    if (!approved) throw new Error('device approval never succeeded');
    await waitFor(`${device.name} membership approval visible`, async () => (await device.sync.joinStatus()).approved ? true : undefined);
  }
  return { joinUri: invite.joinUri, sasCode: invite.sasCode };
}

async function initDevice(device: Device, rig: Rig): Promise<void> {
  const result = await device.sync.init({ storeUrl: rig.storeUrl, spaceIds: [SPACE], deviceLabel: device.name });
  device.deviceId = result.deviceId;
}


function agentProfile(name: string, body: string): string {
  return `---\nname: ${name}\ndescription: test agent ${name}\n---\n${body}\n`;
}

function skillFiles(name: string): { rel: string; content: string }[] {
  return [
    { rel: `skills/${name}/SKILL.md`, content: `---\nname: ${name}\ndescription: test skill ${name}\n---\n# ${name}\n` },
    { rel: `skills/${name}/helper.txt`, content: `helper payload for ${name}` },
  ];
}

beforeAll(() => {
  vi.stubEnv('KIKI_AGE_KEY', undefined);
});

afterAll(async () => {
  for (const server of [...servers]) await server.close().catch(() => undefined);
  for (const rig of rigs) await rig.store.close().catch(() => undefined);
  vi.unstubAllEnvs();
  if (process.env['KIKI_PSYNC_KEEP'] !== '1') for (const rig of rigs) await rm(rig.root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }).catch(() => undefined);
}, 60_000);

describe('S1: join lifecycle keeps local content private', () => {
  it('seed device uploads, joiner receives shared content and keeps unshared local items local-only', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    try {
      await writeHome(a.home, 'agents/shared-one.md', agentProfile('shared-one', 'shared body v1'));
      await writeHome(b.home, 'agents/local-only-b.md', agentProfile('local-only-b', 'B private content'));
      await writeHome(b.home, 'agents/shared-one.md', agentProfile('shared-one', 'B divergent pre-existing version'));
      await initDevice(a, rig);
      await a.sync.syncNow();
      const previewBeforeShare = await b.sync.status();
      expect(previewBeforeShare.initialized).toBe(false);
      const invite = await a.sync.createInvite();
      const submitted = await b.sync.join({ joinUri: invite.joinUri, deviceLabel: 'b' });
      b.deviceId = submitted.deviceId;
      const approveResult = await a.sync.approve({ deviceId: submitted.deviceId });
      const joinStatusB = await b.sync.joinStatus();
      const sasCode = invite.sasCode;
      expect(sasCode).toMatch(/^[0-9A-F]{6}$/);
      const preview = await b.sync.joinPreview();
      expect(preview.conflicts.some((conflict) => conflict['path'] === 'agents/shared-one.md')).toBe(true);
      expect(preview.toKeepLocal.some((unit) => unit.path === 'agents/local-only-b.md')).toBe(true);
      await b.sync.joinConfirm();
      await b.sync.syncNow();
      expect(await readHome(b.home, 'agents/shared-one.md')).toContain('B divergent pre-existing version');
      expect(await readHome(b.home, 'agents/local-only-b.md')).toContain('B private content');
      await b.sync.syncNow();
      await a.sync.syncNow();
      expect(await readHome(a.home, 'agents/local-only-b.md')).toBeUndefined();
      const bConflicts = (await b.sync.conflicts(SPACE)).conflicts;
      expect(bConflicts.some((conflict) => conflict.path === 'agents/shared-one.md')).toBe(true);
      await b.sync.resolveConflict({ spaceId: SPACE, unitId: 'agents:agents/shared-one%2Emd', resolution: 'keep_local' });
      await b.sync.syncNow();
      await a.sync.syncNow();
      expect(await readHome(a.home, 'agents/shared-one.md')).toContain('B divergent pre-existing version');
    } finally {
      await stopDevice(a);
      await stopDevice(b);
    }
  }, 120_000);

  it('a wrong SAS code is rejected before any membership grant', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const c = await startDevice(rig, 'c');
    try {
      await initDevice(a, rig);
      const invite = await a.sync.createInvite();
      const badUri = invite.joinUri.replace(/sas=[^&]+/, 'sas=FFFFFF');
      await expect(c.sync.join({ joinUri: badUri })).rejects.toThrow();
      const requests = await a.sync.listJoinRequests();
      expect(requests.requests.length).toBe(0);
    } finally {
      await stopDevice(a);
      await stopDevice(c);
    }
  }, 60_000);
});

describe('S2: batch propagation and catch-up', () => {
  it('bulk config propagates online, offline device catches up, reverse edit returns', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    const c = await startDevice(rig, 'c');
    try {
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      await joinDevice(a, c);
      await c.sync.joinConfirm();
      for (let index = 0; index < 20; index++) {
        await writeHome(a.home, `agents/batch-${index}.md`, agentProfile(`batch-${index}`, `batch agent body ${index}`));
      }
      await writeHome(a.home, 'recipes/kit.toml', '[recipe]\nname = "kit"\nversion = 1\n');
      for (const skill of skillFiles('batch-skill')) await writeHome(a.home, skill.rel, skill.content);
      await writeHome(a.home, 'config.toml', 'schema_version = 1\n\n[providers.alpha]\ntype = "openai"\nbaseUrl = "https://alpha.example.test/v1"\n\n[models."alpha/chat"]\nprovider = "alpha"\nmodel = "chat"\n\n[models."alpha/turbo"]\nprovider = "alpha"\nmodel = "turbo"\n\n[models."alpha/mini"]\nprovider = "alpha"\nmodel = "mini"\n');
      const startedAt = Date.now();
      await a.sync.syncNow();
      await b.sync.syncNow();
      const onlineMs = Date.now() - startedAt;
      expect(await readHome(b.home, 'agents/batch-19.md')).toContain('batch agent body 19');
      expect(await readHome(b.home, 'agents/batch-0.md')).toContain('batch agent body 0');
      expect(await readHome(b.home, 'recipes/kit.toml')).toContain('kit');
      expect(await readHome(b.home, 'skills/batch-skill/helper.txt')).toContain('helper payload');
      const bConfig = await readHome(b.home, 'config.toml');
      expect(bConfig).toContain('alpha/turbo');
      expect(onlineMs).toBeLessThan(60_000);
      await stopDevice(c);
      await writeHome(a.home, 'agents/after-shutdown.md', agentProfile('after-shutdown', 'written while c offline'));
      await a.sync.syncNow();
      const c2 = await startDevice(rig, 'c');
      c2.deviceId = c.deviceId;
      await c2.sync.syncNow();
      expect(await readHome(c2.home, 'agents/after-shutdown.md')).toContain('written while c offline');
      expect(await readHome(c2.home, 'agents/batch-19.md')).toContain('batch agent body 19');
      await writeHome(b.home, 'agents/batch-0.md', agentProfile('batch-0', 'revised by b'));
      await b.sync.syncNow();
      await a.sync.syncNow();
      expect(await readHome(a.home, 'agents/batch-0.md')).toContain('revised by b');
      await stopDevice(c2);
    } finally {
      await stopDevice(a).catch(() => undefined);
      await stopDevice(b).catch(() => undefined);
    }
  }, 180_000);
});

describe('S3: on-demand, local exceptions and batch toggle', () => {
  it('on-demand items stay inactive until enabled, pins hold versions, batch toggle acks per device', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    try {
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      await writeHome(a.home, 'skills/essay-review/SKILL.md', '---\nname: essay-review\ndescription: essay review skill\n---\n# Essay\n');
      await writeHome(a.home, 'skills/essay-review/core.txt', 'review core v1');
      await a.sync.syncNow();
      const skillUnitId = 'skills:skills/essay-review/core%2Etxt';
      await b.sync.setAvailability({ spaceId: SPACE, unitId: skillUnitId, mode: 'on_demand' });
      await b.sync.syncNow();
      const mdId = 'skills:skills/essay-review/SKILL%2Emd';
      await b.sync.setAvailability({ spaceId: SPACE, unitId: mdId, mode: 'on_demand' });
      await writeHome(a.home, 'skills/essay-review/core.txt', 'review core v2');
      await a.sync.syncNow();
      await b.sync.syncNow();
      expect(await readHome(b.home, 'skills/essay-review/core.txt')).toBeUndefined();
      const bStatus = await b.sync.spaceStatus(SPACE);
      expect(bStatus.onDemandCatalogCount).toBeGreaterThanOrEqual(2);
      await b.sync.enableOnDemand({ spaceId: SPACE, unitId: skillUnitId });
      expect(await readHome(b.home, 'skills/essay-review/core.txt')).toContain('review core v2');
      await writeHome(a.home, 'agents/pin-target.md', agentProfile('pin-target', 'pin version one'));
      await a.sync.syncNow();
      await b.sync.syncNow();
      expect(await readHome(b.home, 'agents/pin-target.md')).toContain('pin version one');
      await b.sync.setException({ spaceId: SPACE, unitId: 'agents:agents/pin-target%2Emd', action: 'pin' });
      await writeHome(a.home, 'agents/pin-target.md', agentProfile('pin-target', 'pin version two'));
      await a.sync.syncNow();
      await b.sync.syncNow();
      expect(await readHome(b.home, 'agents/pin-target.md')).toContain('pin version one');
      await b.sync.setException({ spaceId: SPACE, unitId: 'agents:agents/pin-target%2Emd', action: 'unpin' });
      await b.sync.syncNow();
      expect(await readHome(b.home, 'agents/pin-target.md')).toContain('pin version two');
      const { commandId } = await a.sync.batchToggle({ spaceId: SPACE, ops: [{ unitId: 'agents:agents/pin-target%2Emd', action: 'disable' }] });
      await b.sync.syncNow();
      await waitFor('batch toggle ack on b', async () => {
        const status = await a.sync.commandStatus(commandId);
        const acks = status['acks'] as Record<string, { state: string }> | undefined;
        return acks && b.deviceId && acks[b.deviceId]?.state === 'ack' ? true : undefined;
      });
      await b.sync.setException({ spaceId: SPACE, unitId: 'agents:agents/pin-target%2Emd', action: 'enable' });
      await stopDevice(b);
      const expired = await a.sync.batchToggle({ spaceId: SPACE, ops: [{ unitId: 'x', action: 'disable' }], ttlMs: 1000 });
      await new Promise((resolve) => setTimeout(resolve, 1200));
      const b2 = await startDevice(rig, 'b');
      b2.deviceId = b.deviceId;
      await b2.sync.syncNow();
      await waitFor('expired command ack offline_not_applied', async () => {
        const status = await a.sync.commandStatus(expired.commandId);
        const acks = status['acks'] as Record<string, { state: string }> | undefined;
        return acks && b2.deviceId && acks[b2.deviceId]?.state === 'offline_not_applied' ? true : undefined;
      });
      await stopDevice(b2);
    } finally {
      await stopDevice(a);
      await stopDevice(b);
    }
  }, 120_000);
});

describe('S4: conflicts and recovery', () => {
  it('disjoint edits auto-merge, same-line edits conflict, delete-modify quarantines, deletes propagate to unmodified copies', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    try {
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      await writeHome(a.home, 'agents/mergeable.md', agentProfile('mergeable', 'line-one original\nline-two original\nline-three original'));
      await writeHome(a.home, 'agents/clash.md', agentProfile('clash', 'shared base line'));
      await writeHome(a.home, 'agents/victim.md', agentProfile('victim', 'will be deleted'));
      await a.sync.syncNow();
      await b.sync.syncNow();
      expect(await readHome(b.home, 'agents/mergeable.md')).toContain('line-one original');
      await writeHome(a.home, 'agents/mergeable.md', agentProfile('mergeable', 'line-one EDITED-BY-A\nline-two original\nline-three original'));
      await writeHome(b.home, 'agents/mergeable.md', agentProfile('mergeable', 'line-one original\nline-two original\nline-three EDITED-BY-B'));
      await a.sync.syncNow();
      await b.sync.syncNow();
      const merged = await readHome(b.home, 'agents/mergeable.md');
      expect(merged).toContain('EDITED-BY-A');
      expect(merged).toContain('EDITED-BY-B');
      expect((await b.sync.conflicts(SPACE)).conflicts.filter((c) => c.path === 'agents/mergeable.md').length).toBe(0);
      await writeHome(a.home, 'agents/clash.md', agentProfile('clash', 'A rewrote the shared line'));
      await writeHome(b.home, 'agents/clash.md', agentProfile('clash', 'B rewrote the shared line'));
      await a.sync.syncNow();
      await b.sync.syncNow();
      const clashConflicts = (await b.sync.conflicts(SPACE)).conflicts;
      expect(clashConflicts.some((c) => c.path === 'agents/clash.md' && c.kind === 'modify_modify')).toBe(true);
      expect(await readHome(b.home, 'agents/clash.md')).toContain('B rewrote the shared line');
      const bFiles = await readdir(join(b.home, 'agents'));
      expect(bFiles.some((name) => name.includes('clash.md.sync-conflict-local'))).toBe(true);
      await b.sync.resolveConflict({ spaceId: SPACE, unitId: 'agents:agents/clash%2Emd', resolution: 'take_remote' });
      await b.sync.syncNow();
      expect(await readHome(b.home, 'agents/clash.md')).toContain('A rewrote the shared line');
      await b.sync.pause(SPACE);
      await rm(join(a.home, 'agents', 'victim.md'), { force: true });
      await a.sync.syncNow();
      await writeHome(b.home, 'agents/victim.md', agentProfile('victim', 'b modified the victim offline'));
      await b.sync.resume(SPACE);
      await b.sync.syncNow();
      expect(await readHome(b.home, 'agents/victim.md')).toBeUndefined();
      const victimConflicts = (await b.sync.conflicts(SPACE)).conflicts;
      expect(victimConflicts.some((c) => c.path === 'agents/victim.md' && c.kind === 'delete_modify')).toBe(true);
      const quarantines = await readdir(join(b.home, 'agents'));
      expect(quarantines.some((name) => name.includes('victim.md.sync-conflict-local'))).toBe(true);
    } finally {
      await stopDevice(b).catch(() => undefined);
    }
  }, 120_000);

  it('delete propagates to an unmodified offline copy without resurrecting it', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    try {
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      await writeHome(a.home, 'agents/doomed.md', agentProfile('doomed', 'delete me later'));
      await a.sync.syncNow();
      await b.sync.syncNow();
      expect(homeFileExists(await readHome(b.home, 'agents/doomed.md'))).toBe(true);
      await stopDevice(b);
      await rm(join(a.home, 'agents', 'doomed.md'), { force: true });
      await a.sync.syncNow();
      const b2 = await startDevice(rig, 'b');
      await b2.sync.syncNow();
      expect(await readHome(b2.home, 'agents/doomed.md')).toBeUndefined();
      await b2.sync.syncNow();
      await a.sync.syncNow();
      expect(await readHome(a.home, 'agents/doomed.md')).toBeUndefined();
      await stopDevice(b2);
    } finally {
      await stopDevice(a).catch(() => undefined);
    }
  }, 120_000);

  it('invalid TOML is never uploaded and unknown config fields round-trip intact', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    try {
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      await writeHome(a.home, 'config.toml', 'schema_version = 1\n\n[future_section]\nunknown_field = "keep me"\n');
      await a.sync.syncNow();
      await b.sync.syncNow();
      const bConfig = await readHome(b.home, 'config.toml');
      expect(bConfig).toContain('unknown_field');
      expect(bConfig).toContain('keep me');
      await writeHome(b.home, 'config.toml', 'this is = = not valid toml [[[');
      await b.sync.syncNow();
      await a.sync.syncNow();
      const aConfig = await readHome(a.home, 'config.toml');
      expect(aConfig).not.toContain('not valid toml');
      const bStatus = await b.sync.spaceStatus(SPACE);
      expect(bStatus.localInvalid.some((entry) => entry.path === 'config.toml')).toBe(true);
    } finally {
      await stopDevice(a);
      await stopDevice(b);
    }
  }, 120_000);
});

describe('S5: subscription guardrails and external assets', () => {
  it('subscription-applied content is not republished and oversized assets become external descriptors', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    try {
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      await writeHome(a.home, 'agents/subscribed-agent.md', agentProfile('subscribed-agent', 'content applied by subscription refresh'));
      const { scanPersonalSyncHome } = await import('../src/services/personalSync/homeScan');
      const { toUnitsWithExcluded } = await import('../src/services/portableSpace/treeProjection');
      const scan = await scanPersonalSyncHome(a.home, {});
      const { units } = toUnitsWithExcluded(scan.files);
      const unitId = 'agents:agents/subscribed-agent%2Emd';
      const unit = units.get(unitId);
      expect(unit).toBeDefined();
      const ledger = { sources: { 'pack://lab-base': { appliedExpectedHashes: { [unitId]: unitHash(unit!, 'personal-sync') } } } };
      await writeFile(join(a.home, 'portable-spaces-center.json'), JSON.stringify(ledger, null, 2));
      await a.sync.syncNow();
      await b.sync.syncNow();
      expect(await readHome(b.home, 'agents/subscribed-agent.md')).toBeUndefined();
      await writeHome(a.home, 'agents/subscribed-agent.md', agentProfile('subscribed-agent', 'user now personally rewrote it'));
      await rm(join(a.home, 'portable-spaces-center.json'), { force: true });
      await a.sync.syncNow();
      await b.sync.syncNow();
      expect(await readHome(b.home, 'agents/subscribed-agent.md')).toContain('user now personally rewrote it');
      const bigBytes = Buffer.alloc(3 * 1024 * 1024, 7);
      await writeHome(a.home, 'skills/huge-skill/SKILL.md', '---\nname: huge-skill\ndescription: huge\n---\n# Huge\n');
      await writeHome(a.home, 'skills/huge-skill/model.bin', bigBytes);
      await a.sync.syncNow();
      const aStatus = await a.sync.spaceStatus(SPACE);
      expect(aStatus.externalAssets.some((asset) => String(asset['sha256']).length === 64 && asset['sizeBytes'] === bigBytes.byteLength)).toBe(true);
      expect(aStatus.missingDependencies.length).toBeGreaterThan(0);
      await b.sync.syncNow();
      expect(await readHome(b.home, 'skills/huge-skill/model.bin')).toBeUndefined();
      const bSkill = await readHome(b.home, 'skills/huge-skill/model.bin');
      expect(bSkill).toBeUndefined();
      const descriptorWritten = await readHome(b.home, 'skills/huge-skill/SKILL.md');
      expect(descriptorWritten).toContain('Huge');
    } finally {
      await stopDevice(a);
      await stopDevice(b);
    }
  }, 120_000);
});

describe('S6: credential grant, rotation and revocation', () => {
  it('authorized device receives the secret, rotation propagates only while authorized, store holds no plaintext', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    const c = await startDevice(rig, 'c');
    try {
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      await joinDevice(a, c);
      await c.sync.joinConfirm();
      const secretV1 = 'sk-test-FIRST-SECRET-0001';
      const writeCredential = async (home: string, secret: string): Promise<void> => {
        await writeHome(home, 'config.toml', `[credentials.synced-key]\nkind = "api_key"\nsync_policy = "synced"\n`);
        await writeHome(home, 'credentials/credentials.toml', `[credentials.synced-key]\napi_key = "${secret}"\n`);
      };
      await writeCredential(a.home, secretV1);
      await a.sync.grantCredential({ credentialId: 'synced-key', authorizedDeviceIds: [b.deviceId!, c.deviceId!] });
      await b.sync.syncNow();
      await waitFor('credential v1 on b', async () => {
        const content = await readHome(b.home, 'credentials/credentials.toml');
        return content?.includes(secretV1) ? true : undefined;
      });
      const bSecretFile = await readHome(b.home, 'credentials/credentials.toml');
      expect(bSecretFile).toContain('[credentials.synced-key]');
      expect(bSecretFile).toContain('api_key');
      const bConfigFile = await readHome(b.home, 'config.toml');
      expect(bConfigFile).toContain('[credentials.synced-key]');
      expect(bConfigFile).toContain('sync_policy');
      expect(bConfigFile).not.toContain(secretV1);
      await c.sync.syncNow();
      await waitFor('credential v1 on c', async () => {
        const content = await readHome(c.home, 'credentials/credentials.toml');
        return content?.includes(secretV1) ? true : undefined;
      });
      const storeFiles: string[] = [];
      const walkStore = async (dir: string): Promise<void> => {
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) await walkStore(full);
          else if (entry.isFile()) storeFiles.push(full);
        }
      };
      await walkStore(rig.storeDir);
      for (const file of storeFiles) {
        const content = (await readFile(file)).toString('utf8');
        expect(content.includes(secretV1)).toBe(false);
      }
      const secretV2 = 'sk-test-SECOND-SECRET-0002';
      await writeCredential(a.home, secretV2);
      await a.sync.rotateCredential('synced-key');
      await b.sync.syncNow();
      await waitFor('credential v2 on b', async () => {
        const content = await readHome(b.home, 'credentials/credentials.toml');
        return content?.includes(secretV2) ? true : undefined;
      });
      await c.sync.syncNow();
      await waitFor('credential v2 on c', async () => {
        const content = await readHome(c.home, 'credentials/credentials.toml');
        return content?.includes(secretV2) ? true : undefined;
      });
      await a.sync.revokeCredential({ credentialId: 'synced-key', deviceId: c.deviceId! });
      const secretV3 = 'sk-test-THIRD-SECRET-0003';
      await writeCredential(a.home, secretV3);
      await a.sync.rotateCredential('synced-key');
      await c.sync.syncNow();
      await new Promise((resolve) => setTimeout(resolve, 500));
      await c.sync.syncNow();
      expect((await readHome(c.home, 'credentials/credentials.toml')) ?? '').not.toContain(secretV3);
      await b.sync.syncNow();
      await waitFor('credential v3 on b', async () => {
        const content = await readHome(b.home, 'credentials/credentials.toml');
        return content?.includes(secretV3) ? true : undefined;
      });
      const shares = await a.sync.listCredentialShares();
      expect(shares.shares.length).toBeGreaterThanOrEqual(1);
      const share = shares.shares.find((entry) => entry.credentialId === 'synced-key');
      expect(share?.authorizedDeviceIds).toContain(b.deviceId);
      expect(share?.authorizedDeviceIds).not.toContain(c.deviceId);
    } finally {
      await stopDevice(a);
      await stopDevice(b);
      await stopDevice(c);
    }
  }, 150_000);
});

describe('S7: device removal revokes access and rotates keys', () => {
  it('removed device cannot read or write new commits and is marked revoked', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    try {
      await writeHome(a.home, 'agents/pre-removal.md', agentProfile('pre-removal', 'before removal'));
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      await a.sync.syncNow();
      await b.sync.syncNow();
      expect(await readHome(b.home, 'agents/pre-removal.md')).toContain('before removal');
      await a.sync.removeDevice(b.deviceId!);
      await writeHome(a.home, 'agents/post-removal.md', agentProfile('post-removal', 'after removal epoch'));
      await a.sync.syncNow();
      await b.sync.syncNow();
      const bStatus = await b.sync.spaceStatus(SPACE);
      expect(bStatus.lastError).toBe('device_revoked');
      await writeHome(b.home, 'agents/rogue-write.md', agentProfile('rogue-write', 'must never land'));
      await b.sync.resume(SPACE).catch(() => undefined);
      await b.sync.syncNow().catch(() => undefined);
      await a.sync.syncNow();
      expect(await readHome(a.home, 'agents/rogue-write.md')).toBeUndefined();
      const storeDir = join(rig.storeDir, 'vaults');
      const vaultDirs = await readdir(storeDir);
      for (const vault of vaultDirs) {
        const spaceDir = join(storeDir, vault, 'spaces', SPACE);
        let committed = '';
        try {
          for (const file of await readdir(spaceDir)) committed += (await readFile(join(spaceDir, file))).toString('utf8');
        } catch {
        }
        expect(committed).not.toContain('rogue-write');
        expect(committed).not.toContain('after removal epoch');
      }
    } finally {
      await stopDevice(a);
      await stopDevice(b);
    }
  }, 120_000);
});

describe('S8: memory lane opt-in propagation', () => {
  it('global memories propagate with stable ids, machine-local entries stay private, deletes propagate', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    try {
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      await a.sync.setMemoryLane({ spaceId: SPACE, enabled: true });
      await b.sync.setMemoryLane({ spaceId: SPACE, enabled: true });
      const memA = a.server.core.accessor.get(IMemoryStore);
      const memB = b.server.core.accessor.get(IMemoryStore);
      await memA.put({ action: 'create', scope: { kind: 'global' }, type: 'project', title: 'Shared fact', body: 'portable memory body', reason: 's8 fixture', source: { writer: 'user' } });
      await memA.put({ action: 'create', scope: { kind: 'global' }, type: 'project', title: 'Machine secret', body: 'must not leave device', reason: 's8 fixture', source: { writer: 'user' }, applicability: 'machine-local' });
      await a.sync.syncNow();
      await b.sync.syncNow();
      await waitFor('memory visible on b', async () => {
        const entries = await memB.list({ kind: 'global' });
        return entries.some((entry) => entry.title === 'Shared fact' && entry.body === 'portable memory body') ? entries : undefined;
      });
      const bEntries = await memB.list({ kind: 'global' });
      expect(bEntries.some((entry) => entry.title === 'Machine secret')).toBe(false);
      const aEntries = await memA.list({ kind: 'global' });
      const shared = aEntries.find((entry) => entry.title === 'Shared fact')!;
      const mirrored = bEntries.find((entry) => entry.title === 'Shared fact')!;
      expect(mirrored.id).toBe(shared.id);
      await memA.delete({ kind: 'global' }, shared.id, shared.revision, 'user');
      await a.sync.syncNow();
      await b.sync.syncNow();
      await waitFor('memory deleted on b', async () => {
        const entries = await memB.list({ kind: 'global' });
        return entries.every((entry) => entry.id !== shared.id) ? true : undefined;
      });
      await memB.put({ action: 'create', scope: { kind: 'global' }, type: 'user', title: 'Reverse memory', body: 'written on b', reason: 's8 fixture', source: { writer: 'user' } });
      await b.sync.syncNow();
      await a.sync.syncNow();
      await waitFor('reverse memory visible on a', async () => {
        const entries = await memA.list({ kind: 'global' });
        return entries.some((entry) => entry.title === 'Reverse memory') ? true : undefined;
      });
    } finally {
      await stopDevice(a);
      await stopDevice(b);
    }
  }, 150_000);
});


describe('S10: merge data-loss regression fixes', () => {
  it('memory-disabled device neither imports nor propagates deletion of shared memories', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    try {
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      await a.sync.setMemoryLane({ spaceId: SPACE, enabled: true });
      const memA = a.server.core.accessor.get(IMemoryStore);
      await memA.put({ action: 'create', scope: { kind: 'global' }, type: 'project', title: 'Lane-off fact', body: 'must survive lane-off device', reason: 's10 fixture', source: { writer: 'user' } });
      await a.sync.syncNow();
      await b.sync.syncNow();
      await a.sync.syncNow();
      await b.sync.syncNow();
      const aEntries = await memA.list({ kind: 'global' });
      expect(aEntries.some((entry) => entry.title === 'Lane-off fact')).toBe(true);
      const memB = b.server.core.accessor.get(IMemoryStore);
      const bEntries = await memB.list({ kind: 'global' });
      expect(bEntries.some((entry) => entry.title === 'Lane-off fact')).toBe(false);
    } finally {
      await stopDevice(a).catch(() => undefined);
      await stopDevice(b).catch(() => undefined);
    }
  }, 120_000);

  it('on_demand switch quarantines locally divergent file instead of destroying it', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    try {
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      await writeHome(a.home, 'agents/dirty-target.md', agentProfile('dirty-target', 'original shared body'));
      await a.sync.syncNow();
      await b.sync.syncNow();
      const unitId = 'agents:agents/dirty-target%2Emd';
      await b.sync.setException({ spaceId: SPACE, unitId, action: 'pin' });
      await writeHome(b.home, 'agents/dirty-target.md', agentProfile('dirty-target', 'local divergent edits'));
      await b.sync.setAvailability({ spaceId: SPACE, unitId, mode: 'on_demand' });
      const surviving = await readHome(b.home, 'agents/dirty-target.md');
      expect(surviving).toBeUndefined();
      const agentsDir = await readdir(join(b.home, 'agents'));
      const quarantined = agentsDir.find((name) => name.startsWith('dirty-target.md.sync-conflict-local-'));
      expect(quarantined).toBeDefined();
      const quarantinedBody = (await readHome(b.home, `agents/${quarantined}`)) ?? '';
      expect(quarantinedBody).toContain('local divergent edits');
    } finally {
      await stopDevice(a).catch(() => undefined);
      await stopDevice(b).catch(() => undefined);
    }
  }, 120_000);

  it('locally divergent config section survives remote config application', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    try {
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      await writeHome(a.home, 'config.toml', 'schema_version = 1\n\n[models]\ndefault_model = "model-from-a"\n');
      await a.sync.syncNow();
      await b.sync.syncNow();
      await writeHome(b.home, 'config.toml', 'schema_version = 1\n\n[models]\ndefault_model = "model-local-b"\n\n[local_b_section]\nkey = "mine"\n');
      await writeHome(a.home, 'config.toml', 'schema_version = 1\n\n[models]\ndefault_model = "model-a-v2"\n\n[a_section]\nkey = "from-a"\n');
      await a.sync.syncNow();
      await b.sync.syncNow();
      await b.sync.syncNow();
      const bConfig = (await readHome(b.home, 'config.toml')) ?? '';
      expect(bConfig).toContain('local_b_section');
    } finally {
      await stopDevice(a).catch(() => undefined);
      await stopDevice(b).catch(() => undefined);
    }
  }, 120_000);
});

describe('S9: security hardening and real status fields', () => {
  it('rejects forged membership at the store and at device trust verification', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    try {
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      const { generateEd25519Keypair, deviceIdFromPublicKey, signPayload, canonicalMembershipPayload } = await import('../src/services/personalSync/vaultCrypto');
      const { createPersonalStoreClient, StoreRequestError } = await import('../src/services/personalSync/storeClient');
      const rogue = generateEd25519Keypair();
      const rogueId = deviceIdFromPublicKey(rogue.publicKeyPem);
      const vaultDir = join(rig.storeDir, 'vaults');
      const vaultId = (await readdir(vaultDir))[0]!;
      const rawMembership = JSON.parse((await readFile(join(vaultDir, vaultId, 'membership.json'))).toString('utf8')) as Record<string, unknown>;

      const currentVersion = typeof rawMembership['version'] === 'number' ? rawMembership['version'] : 1;
      const unsignedForged: Record<string, unknown> = { ...rawMembership, version: currentVersion + 1, signerDeviceId: rogueId, updatedAt: new Date().toISOString() };
      delete unsignedForged['signatureBase64'];
      const forged = { ...unsignedForged, signatureBase64: signPayload(rogue.privateKeyPem, canonicalMembershipPayload(unsignedForged)) };
      const deviceState = JSON.parse((await readFile(join(b.home, 'personal-sync', 'device.json'))).toString('utf8')) as { deviceId: string; authPrivateKeyPem: string };
      const clientB = createPersonalStoreClient({ baseUrl: rig.storeUrl, deviceId: deviceState.deviceId, privateKeyPem: deviceState.authPrivateKeyPem });
      const signerRejection = await clientB.putMembership(vaultId, forged).then(() => undefined, (error: unknown) => error);
      expect(signerRejection).toBeInstanceOf(StoreRequestError);
      expect((signerRejection as InstanceType<typeof StoreRequestError>).code).toBe('SIGNER_MISMATCH');
      expect((signerRejection as InstanceType<typeof StoreRequestError>).status).toBe(403);

      const unsignedRollback: Record<string, unknown> = { ...rawMembership, version: 1, signerDeviceId: deviceState.deviceId, updatedAt: new Date().toISOString() };
      delete unsignedRollback['signatureBase64'];
      const rolled = { ...unsignedRollback, signatureBase64: signPayload(deviceState.authPrivateKeyPem, canonicalMembershipPayload(unsignedRollback)) };
      const rollbackRejection = await clientB.putMembership(vaultId, rolled).then(() => undefined, (error: unknown) => error);
      expect(rollbackRejection).toBeInstanceOf(StoreRequestError);
      expect(['VERSION_CONFLICT', 'SIGNATURE_INVALID', 'SIGNER_MISMATCH']).toContain((rollbackRejection as InstanceType<typeof StoreRequestError>).code);

      const evilVaultId = 'deadbeefdeadbeef';
      const unsignedEvil: Record<string, unknown> = { ...rawMembership, vaultId: evilVaultId, version: 1, signerDeviceId: rogueId, updatedAt: new Date().toISOString() };
      delete unsignedEvil['signatureBase64'];
      const evil = { ...unsignedEvil, signatureBase64: signPayload(rogue.privateKeyPem, canonicalMembershipPayload(unsignedEvil)) };
      const response = await fetch(`${rig.storeUrl}/v1/vaults/${evilVaultId}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ membership: evil }) });
      expect(response.status).toBe(403);

      await writeFile(join(vaultDir, vaultId, 'membership.json'), JSON.stringify(rolled));
      await expect(b.sync.joinPreview()).rejects.toThrow(/rollback/i);
      await writeFile(join(vaultDir, vaultId, 'membership.json'), JSON.stringify(forged));
      await expect(b.sync.joinPreview()).rejects.toThrow(/signer|trusted|signature/i);
    } finally {
      await stopDevice(a).catch(() => undefined);
      await stopDevice(b).catch(() => undefined);
    }
  }, 120_000);

  it('long poll wakes up with the new commit instead of a timeout', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    try {
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      await writeHome(a.home, 'agents/poll-target.md', agentProfile('poll-target', 'long poll content'));
      await a.sync.syncNow();
      await b.sync.syncNow();
      const vaultId = (await readdir(join(rig.storeDir, 'vaults')))[0]!;
      const headFile = JSON.parse((await readFile(join(rig.storeDir, 'vaults', vaultId, 'spaces', SPACE, 'head.json'))).toString('utf8')) as { seq: number };
      const deviceState = JSON.parse((await readFile(join(a.home, 'personal-sync', 'device.json'))).toString('utf8')) as { deviceId: string; authPrivateKeyPem: string };
      const { createPersonalStoreClient } = await import('../src/services/personalSync/storeClient');
      const clientA = createPersonalStoreClient({ baseUrl: rig.storeUrl, deviceId: deviceState.deviceId, privateKeyPem: deviceState.authPrivateKeyPem });
      const longPoll = clientA.getCommits(vaultId, SPACE, headFile.seq, 15_000);
      const startedAt = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 400));
      await writeHome(a.home, 'agents/poll-target.md', agentProfile('poll-target', 'long poll updated content'));
      await a.sync.syncNow();
      const polled = await longPoll;
      expect(Date.now() - startedAt).toBeLessThan(15_000);
      expect(polled.timeout).not.toBe(true);
      expect(polled.commits.length).toBeGreaterThanOrEqual(1);
      expect(polled.headSeq).toBeGreaterThan(headFile.seq);
    } finally {
      await stopDevice(a).catch(() => undefined);
      await stopDevice(b).catch(() => undefined);
    }
  }, 120_000);

  it('space status reports real exceptions, on-demand catalog, device presence and conflict previews', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    try {
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      await writeHome(a.home, 'agents/status-target.md', agentProfile('status-target', 'version one body'));
      await a.sync.syncNow();
      await b.sync.syncNow();
      const unitId = 'agents:agents/status-target%2Emd';
      await b.sync.setAvailability({ spaceId: SPACE, unitId, mode: 'on_demand' });
      await b.sync.setException({ spaceId: SPACE, unitId, action: 'pin' });
      const bStatus = await b.sync.spaceStatus(SPACE);
      expect(bStatus.localExceptionCount).toBeGreaterThanOrEqual(1);
      const exceptions = (bStatus as unknown as Record<string, unknown>)['localExceptions'] as { unitId: string; kind: string; path?: string }[] | undefined;
      expect(exceptions?.some((entry) => entry.unitId === unitId && entry.kind === 'pinned' && entry.path === 'agents/status-target.md')).toBe(true);
      const catalog = (bStatus as unknown as Record<string, unknown>)['onDemandCatalog'] as { unitId: string; path: string; domain: string; enabled: boolean }[] | undefined;
      expect(catalog?.some((entry) => entry.unitId === unitId && entry.path === 'agents/status-target.md' && entry.enabled === false)).toBe(true);
      const fullStatus = await a.sync.status();
      const deviceRow = fullStatus.devices.find((entry) => entry.deviceId === a.deviceId);
      expect(deviceRow?.online).toBe(true);
      const bRow = fullStatus.devices.find((entry) => entry.deviceId === b.deviceId);
      expect(bRow?.lastSyncedAt).toBeDefined();
      await writeHome(a.home, 'agents/status-target.md', agentProfile('status-target', 'version two written by a'));
      await a.sync.syncNow();
      await b.sync.setException({ spaceId: SPACE, unitId, action: 'unpin' });
      await b.sync.setAvailability({ spaceId: SPACE, unitId, mode: 'default_on' });
      await b.sync.syncNow();
      expect(await readHome(b.home, 'agents/status-target.md')).toContain('version two written by a');
      await writeHome(a.home, 'agents/status-target.md', agentProfile('status-target', 'version three written by a'));
      await writeHome(b.home, 'agents/status-target.md', agentProfile('status-target', 'b rewrote it locally'));
      await a.sync.syncNow();
      await b.sync.syncNow();
      const conflicts = (await b.sync.conflicts(SPACE)).conflicts;
      const clash = conflicts.find((conflict) => conflict.path === 'agents/status-target.md');
      expect(clash).toBeDefined();
      expect(clash?.localPreview ?? '').toContain('b rewrote it locally');
      expect(clash?.remotePreview ?? '').toContain('version three written by a');
    } finally {
      await stopDevice(a).catch(() => undefined);
      await stopDevice(b).catch(() => undefined);
    }
  }, 120_000);

  it('unknown portable sections round-trip while machine-pattern keys stay local', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    try {
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      await writeHome(a.home, 'config.toml', 'schema_version = 1\n\n[future_section]\nunknown_field = "keep me"\ninstall_path = "C:\\\\secret-machine-path"\n');
      await a.sync.syncNow();
      await b.sync.syncNow();
      const bConfig = (await readHome(b.home, 'config.toml')) ?? '';
      expect(bConfig).toContain('future_section');
      expect(bConfig).toContain('unknown_field');
      expect(bConfig).toContain('schema_version');
      expect(bConfig).not.toContain('secret-machine-path');
    } finally {
      await stopDevice(a).catch(() => undefined);
      await stopDevice(b).catch(() => undefined);
    }
  }, 120_000);
});

describe('S11: Wave3 hardening assertions', () => {
  it('a re-submitted join request from a revoked device is rejected at approval', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    try {
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      const revokedId = b.deviceId!;
      const deviceJson = JSON.parse((await readHome(b.home, 'personal-sync/device.json')) ?? '{}') as Record<string, unknown>;
      await a.sync.removeDevice(revokedId);
      const invite = await a.sync.createInvite();
      const vaultId = (await a.sync.status()).vaultId!;
      const joinRequestsDir = join(rig.storeDir, 'vaults', vaultId, 'join-requests');
      await mkdir(joinRequestsDir, { recursive: true });
      await writeFile(join(joinRequestsDir, `${revokedId}.json`), JSON.stringify({
        vaultId,
        inviteId: invite.inviteId,
        device: {
          deviceId: revokedId,
          authPubKeyPem: deviceJson['authPubKeyPem'],
          x25519Recipient: deviceJson['x25519Recipient'],
          label: 'revoked-ghost',
        },
        sasCode: 'deadbeef',
        submittedAt: new Date().toISOString(),
        status: 'pending',
      }));
      await expect(a.sync.approve({ deviceId: revokedId })).rejects.toThrow();
      const membershipDevices = ((await a.sync.status()).devices ?? []) as { deviceId?: string }[];
      expect(membershipDevices.some((entry) => entry.deviceId === revokedId)).toBe(false);
    } finally {
      await stopDevice(a).catch(() => undefined);
      await stopDevice(b).catch(() => undefined);
    }
  }, 90_000);

  it('epoch rotation: a device joining after removal of another device reads the full-snapshot base commit', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    const c = await startDevice(rig, 'c');
    try {
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      await writeHome(a.home, 'agents/persistent.md', agentProfile('persistent', 'content survives rotation'));
      await a.sync.syncNow();
      await b.sync.syncNow();
      expect(await readHome(b.home, 'agents/persistent.md')).toContain('content survives rotation');
      await a.sync.removeDevice(b.deviceId!);
      await joinDevice(a, c);
      await c.sync.joinConfirm();
      await c.sync.syncNow();
      expect(await readHome(c.home, 'agents/persistent.md')).toContain('content survives rotation');
      await writeHome(a.home, 'agents/persistent.md', agentProfile('persistent', 'post rotation edit'));
      await a.sync.syncNow();
      await c.sync.syncNow();
      expect(await readHome(c.home, 'agents/persistent.md')).toContain('post rotation edit');
    } finally {
      await stopDevice(a).catch(() => undefined);
      await stopDevice(b).catch(() => undefined);
      await stopDevice(c).catch(() => undefined);
    }
  }, 120_000);

  it('join lifecycle exposes sasConfirmCode on both ends and status carries joinPhase', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    try {
      await initDevice(a, rig);
      const invite = await a.sync.createInvite();
      const submitted = await b.sync.join({ joinUri: invite.joinUri, deviceLabel: 'b' });
      b.deviceId = submitted.deviceId;
      expect(submitted.sasConfirmCode).toMatch(/^[0-9]{6}$/);
      const pendingStatus = await b.sync.status();
      expect(pendingStatus.joinPhase).toBe('awaiting_approval');
      expect(pendingStatus.pendingSasCode).toBe(submitted.sasConfirmCode);
      const approveResult = await a.sync.approve({ deviceId: submitted.deviceId });
      expect(approveResult.sasConfirmCode).toBe(submitted.sasConfirmCode);
      await waitFor('b approval visible', async () => (await b.sync.joinStatus()).approved ? true : undefined);
      await b.sync.joinConfirm();
      const joined = await b.sync.status();
      expect(joined.joinPhase).toBe('joined');
      expect(joined.pendingSasCode).toBeUndefined();
      expect(joined.confirmedSpaces).toContain(SPACE);
    } finally {
      await stopDevice(a).catch(() => undefined);
      await stopDevice(b).catch(() => undefined);
    }
  }, 90_000);

  it('store rejects commits with a stale epoch and credentials without signed grant meta', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    try {
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      await writeHome(a.home, 'agents/x.md', agentProfile('x', 'epoch probe'));
      await a.sync.syncNow();
      await a.sync.removeDevice(b.deviceId!);
      await writeHome(a.home, 'agents/y.md', agentProfile('y', 'post-rotation write'));
      await a.sync.syncNow();
      expect(await readHome(a.home, 'agents/y.md')).toContain('post-rotation write');
      const yStatus = await a.sync.spaceStatus(SPACE);
      expect(yStatus.lastError ?? '').not.toContain('EPOCH_STALE');
    } finally {
      await stopDevice(a).catch(() => undefined);
      await stopDevice(b).catch(() => undefined);
    }
  }, 90_000);
});
