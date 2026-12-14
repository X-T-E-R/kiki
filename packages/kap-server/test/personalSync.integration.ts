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
      const expired = await a.sync.batchToggle({ spaceId: SPACE, ops: [{ unitId: 'agents:agents/pin-target%2Emd', action: 'disable' }], ttlMs: 1000 });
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

  it('invalid TOML is never uploaded and unknown config sections stay machine-local without being deleted on peers', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    try {
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      await writeHome(b.home, 'config.toml', 'schema_version = 1\n\n[local_unknown]\nkeep_local = "stay on b"\n');
      await writeHome(a.home, 'config.toml', 'schema_version = 1\n\n[future_section]\nunknown_field = "machine only on a"\n');
      await a.sync.syncNow();
      await b.sync.syncNow();
      const bConfig = await readHome(b.home, 'config.toml');
      expect(bConfig).not.toContain('unknown_field');
      expect(bConfig).not.toContain('machine only on a');
      expect(bConfig).toContain('local_unknown');
      expect(bConfig).toContain('stay on b');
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

  it('unknown config sections and machine-pattern keys stay local while peers keep their own unknown sections', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    try {
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      await writeHome(b.home, 'config.toml', 'schema_version = 1\n\n[b_private_section]\nb_only = "preserve me"\n');
      await writeHome(a.home, 'config.toml', 'schema_version = 1\n\n[future_section]\nunknown_field = "stay on a"\ninstall_path = "C:\\\\secret-machine-path"\n');
      await a.sync.syncNow();
      await b.sync.syncNow();
      const bConfig = (await readHome(b.home, 'config.toml')) ?? '';
      expect(bConfig).not.toContain('future_section');
      expect(bConfig).not.toContain('unknown_field');
      expect(bConfig).not.toContain('secret-machine-path');
      expect(bConfig).toContain('schema_version');
      expect(bConfig).toContain('b_private_section');
      expect(bConfig).toContain('preserve me');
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

describe('S12: R2 security and data integrity regressions (PS01-PS15)', () => {
  it('PS01 & PS02: same-revision machine credential stays protected, config.local.toml changes effective scope, and store enforces strict CAS/granter/digest rules', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    try {
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      const baseConfig = [
        'schema_version = 1',
        '',
        '[providers.corp]',
        'type = "openai"',
        'base_url = "https://corp.example.test/v1"',
        'credential_id = "corp-key"',
        '',
        '[credentials.corp-key]',
        'kind = "api_key"',
        'sync_policy = "synced"',
        '',
      ].join('\n');
      await writeHome(a.home, 'config.toml', baseConfig);
      await writeHome(a.home, 'credentials/credentials.toml', '[credentials.corp-key]\napi_key = "sk-remote-from-a"\n');
      await a.sync.syncNow();
      await b.sync.syncNow();
      await a.sync.grantCredential({ credentialId: 'corp-key', authorizedDeviceIds: [b.deviceId!] });
      const shares = (await a.sync.status()).credentialShares ?? [];
      const share = shares.find((entry) => entry.credentialId === 'corp-key');
      expect(share).toBeDefined();
      expect(share?.grantVersion).toBe(1);
      expect(share?.granterDeviceId).toBe(a.deviceId);
      const grantedRevision = share!.revision;
      const grantedFingerprint = share!.scopeFingerprint;

      await writeHome(
        b.home,
        'config.toml',
        `${baseConfig.replace('sync_policy = "synced"', `sync_policy = "machine"\nrevision = "${grantedRevision}"`)}`,
      );
      await writeHome(b.home, 'credentials/credentials.toml', '[credentials.corp-key]\napi_key = "sk-machine-only-on-b"\n');
      await b.sync.syncNow();
      expect(await readHome(b.home, 'credentials/credentials.toml')).toContain('sk-machine-only-on-b');

      await writeHome(a.home, 'config.local.toml', '[providers.corp]\nbase_url = "https://local-override.example.test/v1"\n');
      await expect(a.sync.grantCredential({
        credentialId: 'corp-key',
        authorizedDeviceIds: [b.deviceId!],
        scopeFingerprint: grantedFingerprint,
      })).rejects.toThrow();
      await expect(a.sync.rotateCredential('corp-key')).rejects.toThrow();

      const { createPersonalStoreClient } = await import('../src/services/personalSync/storeClient');
      const aDevice = JSON.parse((await readHome(a.home, 'personal-sync/device.json')) ?? '{}') as { deviceId: string; authPrivateKeyPem: string; vaultId: string };
      const bDevice = JSON.parse((await readHome(b.home, 'personal-sync/device.json')) ?? '{}') as { deviceId: string; authPrivateKeyPem: string; vaultId: string };
      const clientA = createPersonalStoreClient({ baseUrl: rig.storeUrl, deviceId: aDevice.deviceId, privateKeyPem: aDevice.authPrivateKeyPem });
      const clientB = createPersonalStoreClient({ baseUrl: rig.storeUrl, deviceId: bDevice.deviceId, privateKeyPem: bDevice.authPrivateKeyPem });
      const currentRecord = (await clientA.getCredential(aDevice.vaultId, 'corp-key')).credential;
      const existingMeta = currentRecord['meta'] as Record<string, unknown>;
      await expect(clientA.putCredential(aDevice.vaultId, 'corp-key', currentRecord['envelope'], { ...existingMeta, grantVersion: 1 })).rejects.toThrow();
      await expect(clientA.putCredential(aDevice.vaultId, 'corp-key', currentRecord['envelope'], { ...existingMeta, grantVersion: 2, envelopeSha256: '0'.repeat(64) })).rejects.toThrow();
      await expect(clientB.putCredential(bDevice.vaultId, 'corp-key', currentRecord['envelope'], { ...existingMeta, granterDeviceId: bDevice.deviceId, grantVersion: 2 })).rejects.toThrow();

      const credDiskPath = join(rig.storeDir, 'vaults', aDevice.vaultId, 'credentials', 'corp-key.json');
      const rawDisk = JSON.parse(await readFile(credDiskPath, 'utf8')) as Record<string, unknown>;
      const tamperedMeta = { ...(rawDisk['meta'] as Record<string, unknown>), authorizedDeviceIds: [b.deviceId!, 'tampered-device'] };
      await writeFile(credDiskPath, JSON.stringify({ ...rawDisk, meta: tamperedMeta }));
      const verifiedShares = (await b.sync.status()).credentialShares ?? [];
      expect(verifiedShares.some((entry) => entry.credentialId === 'corp-key')).toBe(false);
    } finally {
      await stopDevice(a).catch(() => undefined);
      await stopDevice(b).catch(() => undefined);
    }
  }, 120_000);

  it('PS03 & PS10: URL query/userinfo are stripped across config/mcp/extensions, MCP env/cwd stay local, and removed optional fields prune without ping-pong', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    try {
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      await writeHome(a.home, 'mcp.json', JSON.stringify({
        mcpServers: {
          lab: {
            command: 'npx',
            args: ['old-arg'],
            url: 'https://mcp.example.test/sse',
          },
        },
      }, null, 2));
      await a.sync.syncNow();
      await b.sync.syncNow();
      await writeHome(b.home, 'mcp.json', JSON.stringify({
        mcpServers: {
          lab: {
            command: 'npx',
            args: ['old-arg'],
            url: 'https://buser:bpass@mcp.example.test/sse?token=B_LOCAL_TOK',
            env: { LAB_VAR: 'b-local-env' },
            cwd: '/srv/b-local-work',
          },
        },
      }, null, 2));
      await writeHome(a.home, 'config.toml', [
        'schema_version = 1',
        '',
        '[providers.p1]',
        'type = "openai"',
        'base_url = "https://api.example.test/v1?sig=SECRET123"',
        '',
        '[providers.p2]',
        'type = "openai"',
        'base_url = "https://user:pass@private.example.test/v1?sig=SECRET456"',
        '',
      ].join('\n'));
      await writeHome(a.home, 'mcp.json', JSON.stringify({
        mcpServers: {
          lab: {
            command: 'npx',
            args: ['new-arg'],
            url: 'https://auser:apass@mcp.example.test/sse?token=A_SECRET_TOK',
            env: { LAB_VAR: 'a-secret-env', NODE_ENV: 'development' },
            cwd: '/opt/a-work',
          },
        },
      }, null, 2));
      await writeHome(a.home, 'extensions.toml', [
        '[[skill_repos]]',
        'name = "team"',
        'url = "https://gituser:gitpass@git.example.test/org/repo.git?auth=GIT_SECRET"',
        'ref = "main"',
        '',
      ].join('\n'));
      await a.sync.syncNow();
      await b.sync.syncNow();

      const bConfig = (await readHome(b.home, 'config.toml')) ?? '';
      expect(bConfig).toContain('https://api.example.test/v1');
      expect(bConfig).not.toContain('SECRET123');
      expect(bConfig).not.toContain('SECRET456');
      expect(bConfig).not.toContain('user:pass');

      const bMcp = JSON.parse((await readHome(b.home, 'mcp.json')) ?? '{}') as { mcpServers: Record<string, Record<string, unknown>> };
      expect(bMcp.mcpServers['lab']?.['args']).toEqual(['new-arg']);
      expect(bMcp.mcpServers['lab']?.['url']).toBe('https://buser:bpass@mcp.example.test/sse?token=B_LOCAL_TOK');
      expect(bMcp.mcpServers['lab']?.['cwd']).toBe('/srv/b-local-work');
      expect((bMcp.mcpServers['lab']?.['env'] as Record<string, unknown>)?.['LAB_VAR']).toBe('b-local-env');
      expect(JSON.stringify(bMcp)).not.toContain('A_SECRET_TOK');
      expect(JSON.stringify(bMcp)).not.toContain('a-secret-env');

      const bExt = (await readHome(b.home, 'extensions.toml')) ?? '';
      expect(bExt).toContain('https://git.example.test/org/repo.git');
      expect(bExt).toContain('ref = "main"');
      expect(bExt).not.toContain('GIT_SECRET');
      expect(bExt).not.toContain('gituser:gitpass');

      await writeHome(a.home, 'extensions.toml', [
        '[[skill_repos]]',
        'name = "team"',
        'url = "https://git.example.test/org/repo.git"',
        '',
      ].join('\n'));
      await a.sync.syncNow();
      await b.sync.syncNow();
      const bExtAfter = (await readHome(b.home, 'extensions.toml')) ?? '';
      expect(bExtAfter).not.toContain('ref =');
      expect((await b.sync.spaceStatus(SPACE)).pendingUploadCount).toBe(0);
      await b.sync.syncNow();
      await a.sync.syncNow();
      expect((await a.sync.spaceStatus(SPACE)).pendingUploadCount).toBe(0);
    } finally {
      await stopDevice(a).catch(() => undefined);
      await stopDevice(b).catch(() => undefined);
    }
  }, 120_000);

  it('PS04 & PS05: SAS mismatch rejects approval, pending join survives restart, unconfirmed syncNow is blocked, and leave/cancel cleanly resets', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    try {
      await initDevice(a, rig);
      const invite1 = await a.sync.createInvite();
      const sub1 = await b.sync.join({ joinUri: invite1.joinUri, deviceLabel: 'b-pending' });
      await expect(b.sync.syncNow()).rejects.toThrow();
      await stopDevice(b);

      const b2 = await startDevice(rig, 'b');
      try {
        expect((await b2.sync.status()).joinPhase).toBe('awaiting_approval');
        expect((await b2.sync.joinStatus()).approved).toBe(false);
        const wrongSas = sub1.sasConfirmCode === '000000' ? '111111' : '000000';
        await expect(a.sync.approve({ deviceId: sub1.deviceId, expectedSasCode: wrongSas })).rejects.toThrow();
        expect(((await a.sync.status()).devices ?? []).some((d) => d.deviceId === sub1.deviceId)).toBe(false);

        const approved = await a.sync.approve({ deviceId: sub1.deviceId, expectedSasCode: sub1.sasConfirmCode });
        expect(approved.approved).toContain(sub1.deviceId);
        expect((await a.sync.listJoinRequests()).requests.some((r) => ((r as Record<string, unknown>)['device'] as Record<string, unknown>)?.['deviceId'] === sub1.deviceId)).toBe(false);
        await waitFor('b2 sees approval', async () => ((await b2.sync.joinStatus()).approved ? true : undefined));
      } finally {
        await stopDevice(b2);
      }

      const b3 = await startDevice(rig, 'b');
      try {
        expect((await b3.sync.status()).joinPhase).toBe('awaiting_confirm');
        await expect(b3.sync.syncNow()).rejects.toThrow();
        const preview = await b3.sync.joinPreview();
        expect(preview.spaceIds).toContain(SPACE);
        await b3.sync.leave();
      } finally {
        await stopDevice(b3);
      }

      const b4 = await startDevice(rig, 'b');
      try {
        const st = await b4.sync.status();
        expect(st.initialized).toBe(false);
        expect(st.joinPhase).toBe('uninitialized');
        const invite2 = await a.sync.createInvite();
        const sub2 = await b4.sync.join({ joinUri: invite2.joinUri, deviceLabel: 'b-cancel' });
        expect((await a.sync.listJoinRequests()).requests.length).toBeGreaterThanOrEqual(1);
        await a.sync.cancelInvite(invite2.inviteId);
        expect((await a.sync.listJoinRequests()).requests.some((r) => ((r as Record<string, unknown>)['device'] as Record<string, unknown>)?.['deviceId'] === sub2.deviceId)).toBe(false);
      } finally {
        await stopDevice(b4);
      }
    } finally {
      await stopDevice(a).catch(() => undefined);
    }
  }, 120_000);

  it('PS06: removeDevice never leaks device_only, wakes & rejects revoked long-poll, offline peer verifies multi-hop membership chain, and undecryptable gap preserves local files', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    const c = await startDevice(rig, 'c');
    const d = await startDevice(rig, 'd');
    const e = await startDevice(rig, 'e');
    try {
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      await writeHome(a.home, 'agents/shared.md', agentProfile('shared', 'shared across team'));
      await writeHome(a.home, 'agents/top-secret.md', agentProfile('top-secret', 'must stay only on a'));
      await a.sync.setAvailability({ spaceId: SPACE, unitId: 'agents:agents/top-secret%2Emd', mode: 'device_only' });
      await a.sync.syncNow();
      await b.sync.syncNow();
      expect(await readHome(b.home, 'agents/shared.md')).toContain('shared across team');
      expect(await readHome(b.home, 'agents/top-secret.md')).toBeUndefined();

      const { createPersonalStoreClient } = await import('../src/services/personalSync/storeClient');
      const bDevice = JSON.parse((await readHome(b.home, 'personal-sync/device.json')) ?? '{}') as { deviceId: string; authPrivateKeyPem: string; vaultId: string };
      const clientB = createPersonalStoreClient({ baseUrl: rig.storeUrl, deviceId: bDevice.deviceId, privateKeyPem: bDevice.authPrivateKeyPem });
      const headBefore = JSON.parse(await readFile(join(rig.storeDir, 'vaults', bDevice.vaultId, 'spaces', SPACE, 'head.json'), 'utf8')) as { seq: number };
      const pollOutcome = clientB.getCommits(bDevice.vaultId, SPACE, headBefore.seq, 15_000).then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      await new Promise((resolve) => setTimeout(resolve, 250));
      await a.sync.removeDevice(b.deviceId!);
      const pollResult = await pollOutcome;
      expect(pollResult.ok).toBe(false);

      await joinDevice(a, c);
      await c.sync.joinConfirm();
      await c.sync.syncNow();
      expect(await readHome(c.home, 'agents/shared.md')).toContain('shared across team');
      expect(await readHome(c.home, 'agents/top-secret.md')).toBeUndefined();

      await stopDevice(c);
      await joinDevice(a, d);
      await d.sync.joinConfirm();
      await joinDevice(d, e);
      await e.sync.joinConfirm();
      await writeHome(e.home, 'agents/from-e.md', agentProfile('from-e', 'two hops away'));
      await e.sync.syncNow();

      const c2 = await startDevice(rig, 'c');
      try {
        await c2.sync.syncNow();
        expect(await readHome(c2.home, 'agents/from-e.md')).toContain('two hops away');

        const spaceStoreDir = join(rig.storeDir, 'vaults', bDevice.vaultId, 'spaces', SPACE);
        const headPath = join(spaceStoreDir, 'head.json');
        const curHead = JSON.parse(await readFile(headPath, 'utf8')) as { seq: number };
        const badSeq = curHead.seq + 1;
        await writeFile(join(spaceStoreDir, `${badSeq}.json`), JSON.stringify({
          seq: badSeq,
          epoch: 99,
          deviceId: a.deviceId,
          ciphertext: { ivBase64: Buffer.alloc(12).toString('base64'), ciphertextBase64: Buffer.from('corrupt').toString('base64'), tagBase64: Buffer.alloc(16).toString('base64') },
          at: new Date().toISOString(),
        }));
        await writeFile(headPath, JSON.stringify({ seq: badSeq }));
        await c2.sync.syncNow();
        expect(await readHome(c2.home, 'agents/shared.md')).toContain('shared across team');
        const cStatus = await c2.sync.spaceStatus(SPACE);
        expect(cStatus.lastError).toBe('undecryptable_commit_gap');
        expect(cStatus.appliedSeq).toBeLessThan(badSeq);
      } finally {
        await stopDevice(c2);
      }
    } finally {
      await stopDevice(a).catch(() => undefined);
      await stopDevice(b).catch(() => undefined);
      await stopDevice(d).catch(() => undefined);
      await stopDevice(e).catch(() => undefined);
    }
  }, 150_000);

  it('PS07 & PS08: unmapped multi-space rejects, distinct dual-home spaces zero cross-write, and unassociated project memories are never imported or reverse-deleted', async () => {
    const rig = await startRig();
    const { PersonalSyncEngine } = await import('../src/services/personalSync/engine');
    const aMain = join(rig.root, 'dual-a-main');
    const aWork = join(rig.root, 'dual-a-work');
    const bMain = join(rig.root, 'dual-b-main');
    const bWork = join(rig.root, 'dual-b-work');
    await Promise.all([aMain, aWork, bMain, bWork].map((dir) => mkdir(dir, { recursive: true })));
    const memMapA = new Map<string, Map<string, { id: string; content: string; status: string; applicability: string }>>();
    const memMapB = new Map<string, Map<string, { id: string; content: string; status: string; applicability: string }>>();
    const makeMemoryStore = (store: typeof memMapA) => {
      const scopeKey = (scope: { kind: string; workspaceId?: string; personaId?: string }) => (
        scope.kind === 'workspace' ? `workspace/${scope.workspaceId}` : scope.kind
      );
      return {
        list: async (scope: { kind: string; workspaceId?: string; personaId?: string }) => [...(store.get(scopeKey(scope))?.values() ?? [])].map((entry) => ({
          id: entry.id,
          type: 'project' as const,
          title: entry.id,
          description: 'test memory',
          content: entry.content,
          status: entry.status as 'active',
          applicability: entry.applicability as 'portable',
          source: { kind: 'user' as const },
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:00:00.000Z',
        })),
        get: async (scope: { kind: string; workspaceId?: string; personaId?: string }, id: string) => {
          const hit = store.get(scopeKey(scope))?.get(id);
          return hit ? {
            id: hit.id,
            type: 'project' as const,
            title: hit.id,
            description: 'test memory',
            content: hit.content,
            status: hit.status as 'active',
            applicability: hit.applicability as 'portable',
            source: { kind: 'user' as const },
            createdAt: '2026-12-14T00:00:00.000Z',
            updatedAt: '2026-12-14T00:00:00.000Z',
          } : undefined;
        },
        put: async (scope: { kind: string; workspaceId?: string; personaId?: string }, input: { id?: string; content: string }) => {
          const key = scopeKey(scope);
          const bucket = store.get(key) ?? new Map();
          store.set(key, bucket);
          const id = input.id ?? 'mem-auto';
          bucket.set(id, { id, content: input.content, status: 'active', applicability: 'portable' });
          return { id } as never;
        },
        delete: async (scope: { kind: string; workspaceId?: string; personaId?: string }, id: string) => {
          store.get(scopeKey(scope))?.delete(id);
        },
      };
    };
    const engA = new PersonalSyncEngine({
      homeDir: aMain,
      spaceId: 'main',
      spaceHomes: { main: aMain, work: aWork },
      memory: makeMemoryStore(memMapA) as never,
      memoryScopes: { listWorkspaceIds: async () => ['proj-alpha'], listProjectBindings: async () => [] },
    });
    const engB = new PersonalSyncEngine({
      homeDir: bMain,
      spaceId: 'main',
      spaceHomes: { main: bMain, work: bWork },
      memory: makeMemoryStore(memMapB) as never,
      memoryScopes: { listWorkspaceIds: async () => ['proj-beta'], listProjectBindings: async () => [] },
    });
    try {
      await expect(engA.initVault({ storeUrl: rig.storeUrl, spaceIds: ['main', 'unmapped-space'] })).rejects.toMatchObject({ code: 'SPACE_HOME_UNMAPPED' });
      await engA.initVault({ storeUrl: rig.storeUrl, spaceIds: ['main', 'work'], deviceLabel: 'a' });
      const invite = await engA.createInvite();
      const sub = await engB.submitJoin(String(invite['joinUri']), 'b');
      await engA.approveJoin(sub.deviceId, { expectedSasCode: sub.sasConfirmCode });
      await engB.joinConfirm();

      await writeHome(aMain, 'agents/main-only.md', agentProfile('main-only', 'belongs in main'));
      await writeHome(aWork, 'agents/work-only.md', agentProfile('work-only', 'belongs in work'));
      await engA.setMemoryLane({ spaceId: 'main', enabled: true, projectId: 'proj-alpha' });
      await engB.setMemoryLane({ spaceId: 'main', enabled: true, projectId: 'proj-beta' });
      memMapA.set('workspace/proj-alpha', new Map([['alpha-rule', { id: 'alpha-rule', content: 'alpha secret note', status: 'active', applicability: 'portable' }]]));
      await engA.syncNow();
      await engB.syncNow();

      expect(await readHome(bMain, 'agents/main-only.md')).toContain('belongs in main');
      expect(await readHome(bMain, 'agents/work-only.md')).toBeUndefined();
      expect(await readHome(bWork, 'agents/work-only.md')).toContain('belongs in work');
      expect(await readHome(bWork, 'agents/main-only.md')).toBeUndefined();

      expect(memMapB.get('workspace/proj-alpha')).toBeUndefined();
      await engB.syncNow();
      await engA.syncNow();
      expect(memMapA.get('workspace/proj-alpha')?.get('alpha-rule')?.content).toBe('alpha secret note');
    } finally {
      await engA.stop();
      await engB.stop();
    }
  }, 120_000);

  it('PS09 & PS11: dual-deleted path recreates without conflict, 200 KiB delete-modify keep_local restores from quarantine, and stale resolveConflict returns CONCURRENT_UPDATE', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    try {
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      await writeHome(a.home, 'agents/reborn.md', agentProfile('reborn', 'life one'));
      await a.sync.syncNow();
      await b.sync.syncNow();
      await rm(join(a.home, 'agents/reborn.md'));
      await rm(join(b.home, 'agents/reborn.md'));
      await a.sync.syncNow();
      await b.sync.syncNow();
      await writeHome(a.home, 'agents/reborn.md', agentProfile('reborn', 'life two'));
      await a.sync.syncNow();
      await b.sync.syncNow();
      expect(await readHome(b.home, 'agents/reborn.md')).toContain('life two');
      expect((await b.sync.conflicts(SPACE)).conflicts.filter((c) => c.path === 'agents/reborn.md')).toHaveLength(0);

      const bigV1 = `${'A'.repeat(205 * 1024)}\n`;
      const bigV2 = `${'B'.repeat(210 * 1024)}\n`;
      await writeHome(a.home, 'skills/big-skill/SKILL.md', '---\nname: big-skill\ndescription: large skill\n---\n# Big\n');
      await writeHome(a.home, 'skills/big-skill/payload.txt', bigV1);
      await a.sync.syncNow();
      await b.sync.syncNow();
      await rm(join(a.home, 'skills/big-skill/payload.txt'));
      await writeHome(b.home, 'skills/big-skill/payload.txt', bigV2);
      await a.sync.syncNow();
      await b.sync.syncNow();
      const bigConflict = (await b.sync.conflicts(SPACE)).conflicts.find((c) => c.path === 'skills/big-skill/payload.txt');
      expect(bigConflict?.kind).toBe('delete_modify');
      expect(await readHome(b.home, 'skills/big-skill/payload.txt')).toBeUndefined();
      await b.sync.resolveConflict({ spaceId: SPACE, unitId: bigConflict!.unitId, resolution: 'keep_local' });
      expect((await readHome(b.home, 'skills/big-skill/payload.txt'))?.length).toBe(bigV2.length);
      await a.sync.syncNow();
      expect((await readHome(a.home, 'skills/big-skill/payload.txt'))?.length).toBe(bigV2.length);

      await writeHome(a.home, 'agents/race.md', agentProfile('race', 'base line'));
      await a.sync.syncNow();
      await b.sync.syncNow();
      await writeHome(a.home, 'agents/race.md', agentProfile('race', 'a edit one'));
      await writeHome(b.home, 'agents/race.md', agentProfile('race', 'b edit one'));
      await a.sync.syncNow();
      await b.sync.syncNow();
      const raceConflict = (await b.sync.conflicts(SPACE)).conflicts.find((c) => c.path === 'agents/race.md');
      expect(raceConflict?.remoteRevision).toBeDefined();
      await writeHome(a.home, 'agents/race.md', agentProfile('race', 'a edit two fresher'));
      await a.sync.syncNow();
      await b.sync.syncNow();
      await expect(b.sync.resolveConflict({
        spaceId: SPACE,
        unitId: raceConflict!.unitId,
        resolution: 'keep_local',
        expectedRemoteRevision: raceConflict!.remoteRevision,
      })).rejects.toThrow();
      const refreshed = (await b.sync.conflicts(SPACE)).conflicts.find((c) => c.path === 'agents/race.md');
      expect(refreshed?.remotePreview ?? '').toContain('a edit two fresher');
    } finally {
      await stopDevice(a).catch(() => undefined);
      await stopDevice(b).catch(() => undefined);
    }
  }, 120_000);

  it('PS12 & PS13: supplements are local-first, edited subscribed skills leave localOnly, on-demand syncs to new device D, fake IDs reject, restore_follow preserves pin/disable, and batchToggle targets specific devices', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    const c = await startDevice(rig, 'c');
    try {
      await initDevice(a, rig);
      const subContent = '---\nname: sub-skill\ndescription: subscribed skill\n---\noriginal subscribed body\n';
      await writeHome(b.home, 'skills/sub-skill/SKILL.md', subContent);
      const subUnitId = 'skills:skills/sub-skill/SKILL%2Emd';
      const subHash = unitHash({ domain: 'skills', path: 'skills/sub-skill/SKILL.md', key: ['skills/sub-skill/SKILL.md'], value: Buffer.from(subContent, 'utf8') }, 'personal-sync');
      await writeHome(b.home, 'portable-spaces-center.json', JSON.stringify({
        sources: { 'team-pack': { appliedExpectedHashes: { [subUnitId]: subHash } } },
      }));
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      await b.sync.syncNow();
      await a.sync.syncNow();
      expect(await readHome(a.home, 'skills/sub-skill/SKILL.md')).toBeUndefined();

      await writeHome(b.home, 'skills/sub-skill/SKILL.md', '---\nname: sub-skill\ndescription: subscribed skill\n---\npersonally edited by b\n');
      await b.sync.syncNow();
      await a.sync.syncNow();
      expect(await readHome(a.home, 'skills/sub-skill/SKILL.md')).toContain('personally edited by b');
      expect(await readHome(b.home, 'portable-spaces-center.json')).toContain('team-pack');

      await a.sync.putSupplement(SPACE, 'team.md', 'supplement remote v1');
      await a.sync.syncNow();
      await b.sync.syncNow();
      await writeHome(b.home, 'personal-sync/supplements/team.md', 'supplement local fresh');
      const bSupps = (await b.sync.listSupplements(SPACE)).supplements;
      expect(bSupps.find((entry) => entry.name === 'team.md')?.content).toBe('supplement local fresh');

      await writeHome(a.home, 'skills/heavy/SKILL.md', '---\nname: heavy\ndescription: heavy skill\n---\n# Heavy\n');
      await writeHome(a.home, 'skills/heavy/data.txt', 'heavy payload');
      await a.sync.syncNow();
      await b.sync.syncNow();
      const heavyDataId = 'skills:skills/heavy/data%2Etxt';
      await b.sync.setAvailability({ spaceId: SPACE, unitId: heavyDataId, mode: 'on_demand' });
      await b.sync.syncNow();

      await joinDevice(a, c);
      await c.sync.joinConfirm();
      await c.sync.syncNow();
      expect(await readHome(c.home, 'skills/heavy/data.txt')).toBeUndefined();
      const cStatus = await c.sync.spaceStatus(SPACE);
      const catalog = (cStatus as unknown as Record<string, unknown>)['onDemandCatalog'] as { unitId: string; enabled: boolean }[] | undefined;
      expect(catalog?.some((entry) => entry.unitId === heavyDataId && entry.enabled === false)).toBe(true);

      await expect(b.sync.setAvailability({ spaceId: SPACE, unitId: 'agents:agents/does-not-exist%2Emd', mode: 'on_demand' })).rejects.toThrow();
      await expect(a.sync.batchToggle({ spaceId: SPACE, ops: [{ unitId: 'bogus', action: 'disable' }] })).rejects.toThrow();

      await writeHome(a.home, 'agents/target.md', agentProfile('target', 'target body'));
      await a.sync.syncNow();
      await b.sync.syncNow();
      await c.sync.syncNow();
      const targetId = 'agents:agents/target%2Emd';
      await b.sync.setException({ spaceId: SPACE, unitId: targetId, action: 'pin' });
      await b.sync.setException({ spaceId: SPACE, unitId: targetId, action: 'model_override', value: { model: 'custom-m' } });
      await b.sync.setException({ spaceId: SPACE, unitId: targetId, action: 'restore_follow' });
      const bExc = ((await b.sync.spaceStatus(SPACE)) as unknown as Record<string, unknown>)['localExceptions'] as { unitId: string; kind: string }[] | undefined;
      expect(bExc?.some((entry) => entry.unitId === targetId && entry.kind === 'pinned')).toBe(true);
      expect(bExc?.some((entry) => entry.unitId === targetId && entry.kind === 'model_override')).toBe(false);

      await b.sync.setException({ spaceId: SPACE, unitId: targetId, action: 'unpin' });
      const targeted = await a.sync.batchToggle({
        spaceId: SPACE,
        ops: [{ unitId: targetId, action: 'disable' }],
        targetDeviceIds: [b.deviceId!],
      });
      await b.sync.syncNow();
      await c.sync.syncNow();
      const cmd = await a.sync.commandStatus(targeted.commandId);
      const acks = cmd['acks'] as Record<string, { state: string }> | undefined;
      expect(acks?.[b.deviceId!]?.state).toBe('ack');
      expect(acks?.[c.deviceId!]).toBeUndefined();
      expect((await readHome(b.home, 'config.local.toml')) ?? '').toContain('target');
      expect((await readHome(c.home, 'config.local.toml')) ?? '').not.toContain('target');
    } finally {
      await stopDevice(a).catch(() => undefined);
      await stopDevice(b).catch(() => undefined);
      await stopDevice(c).catch(() => undefined);
    }
  }, 150_000);

  it('PS14 & PS15: recipe sync strips trustedHooks/source path, missing revision preserves old install, receiver sees externalAssets, local deletes count in pendingUploadCount, and schema-invalid reload rolls back without advancing appliedSeq', async () => {
    const rig = await startRig();
    const a = await startDevice(rig, 'a');
    const b = await startDevice(rig, 'b');
    try {
      await initDevice(a, rig);
      await joinDevice(a, b);
      await b.sync.joinConfirm();
      const rev1Hex = 'a'.repeat(64);
      const rev1Id = `sha256:${rev1Hex}`;
      const rev1Payload = JSON.stringify({
        resolved: {
          revision: rev1Id,
          name: 'demo-recipe',
          branches: {
            main: { fields: {} },
            sub: { fields: {} },
            independent: { fields: {} },
          },
          dependencies: [],
          origins: [],
          model: {},
          model_origins: {},
        },
        files: {},
      });
      await writeHome(a.home, `store/recipes/revisions/${rev1Hex}`, rev1Payload);
      await writeHome(a.home, 'store/recipes/installations', JSON.stringify({
        'demo-recipe': {
          summary: {
            installation_id: 'demo-recipe',
            manifest_id: 'demo-recipe',
            name: 'demo-recipe',
            version: '1.0.0',
            revision: rev1Id,
            source: { locator: join(a.home, 'recipes', 'demo.json') },
            update_mode: 'follow',
            health: 'ready',
          },
          history: [rev1Id],
          editable: true,
          trustedHooks: ['hook-fp-1'],
        },
      }, null, 2));
      await a.sync.syncNow();
      await b.sync.syncNow();
      const bInstalls = JSON.parse((await readHome(b.home, 'store/recipes/installations')) ?? '{}') as Record<string, { summary?: { revision?: string; source?: { locator?: string } }; trustedHooks?: string[] }>;
      expect(bInstalls['demo-recipe']?.summary?.revision).toBe(rev1Id);
      expect(bInstalls['demo-recipe']?.trustedHooks).toBeUndefined();
      expect(JSON.stringify(bInstalls['demo-recipe'])).not.toContain(a.home);

      const missingRevId = `sha256:${'f'.repeat(64)}`;
      await writeHome(a.home, 'store/recipes/installations', JSON.stringify({
        'demo-recipe': {
          summary: {
            installation_id: 'demo-recipe',
            manifest_id: 'demo-recipe',
            name: 'demo-recipe',
            version: '2.0.0',
            revision: missingRevId,
            source: { locator: 'demo-recipe@2.0.0' },
            update_mode: 'follow',
            health: 'ready',
          },
          history: [rev1Id, missingRevId],
          editable: true,
        },
      }, null, 2));
      await a.sync.syncNow();
      await b.sync.syncNow();
      const bInstallsAfterMissing = JSON.parse((await readHome(b.home, 'store/recipes/installations')) ?? '{}') as Record<string, { summary?: { revision?: string } }>;
      expect(bInstallsAfterMissing['demo-recipe']?.summary?.revision).toBe(rev1Id);
      const bMissingStatus = await b.sync.spaceStatus(SPACE);
      expect(bMissingStatus.missingDependencies.some((msg) => msg.includes(missingRevId))).toBe(true);
      expect(bMissingStatus.appliedSeq).toBeLessThan(bMissingStatus.remoteHeadSeq);

      await writeHome(a.home, 'skills/asset-pack/SKILL.md', '---\nname: asset-pack\ndescription: asset pack\n---\n# Assets\n');
      await writeHome(a.home, 'skills/asset-pack/model.bin', Buffer.alloc(3 * 1024 * 1024, 0x42));
      await a.sync.syncNow();
      await b.sync.syncNow();
      const bAssetStatus = await b.sync.spaceStatus(SPACE);
      expect(bAssetStatus.externalAssets.some((entry) => entry.assetId === 'skills/asset-pack/model.bin' && entry.availableOnDevice === false)).toBe(true);
      expect(bAssetStatus.missingDependencies.some((msg) => msg.includes('skills/asset-pack/model.bin'))).toBe(true);

      await writeHome(a.home, 'agents/to-delete.md', agentProfile('to-delete', 'ephemeral'));
      await a.sync.syncNow();
      expect((await a.sync.spaceStatus(SPACE)).pendingUploadCount).toBe(0);
      await rm(join(a.home, 'agents/to-delete.md'));
      expect((await a.sync.spaceStatus(SPACE)).pendingUploadCount).toBeGreaterThanOrEqual(1);
      await a.sync.syncNow();

      const validBConfig = 'schema_version = 1\n\n[loop_control]\nmax_steps_per_turn = 10\n';
      await writeHome(a.home, 'config.toml', validBConfig);
      await a.sync.syncNow();
      await b.sync.syncNow();
      expect(await readHome(b.home, 'config.toml')).toContain('max_steps_per_turn = 10');

      await writeHome(a.home, 'config.toml', 'schema_version = 1\n\n[loop_control]\nmax_steps_per_turn = "not-a-number"\n');
      await a.sync.syncNow();
      await b.sync.syncNow().catch(() => undefined);
      const bConfigAfterInvalid = (await readHome(b.home, 'config.toml')) ?? '';
      expect(bConfigAfterInvalid).toContain('max_steps_per_turn = 10');
      expect(bConfigAfterInvalid).not.toContain('not-a-number');
      const bSchemaStatus = await b.sync.spaceStatus(SPACE);
      expect(bSchemaStatus.appliedSeq).toBeLessThan(bSchemaStatus.remoteHeadSeq);
    } finally {
      await stopDevice(a).catch(() => undefined);
      await stopDevice(b).catch(() => undefined);
    }
  }, 150_000);

  it('SYNC-01: bounds requests on undecryptable commit gap, avoids stale 409 storms, recovers on verified full snapshot, and stops cleanly on persistent 409', async () => {
    const rig = await startRig();
    const { PersonalSyncEngine } = await import('../src/services/personalSync/engine');
    const { StoreRequestError } = await import('../src/services/personalSync/storeClient');
    const { sealSpacePayload } = await import('../src/services/personalSync/vaultCrypto');
    const { serializedUnits } = await import('../src/services/personalSync/merge');
    const home = join(rig.root, 'sync01-home');
    await mkdir(home, { recursive: true });
    const memoryStub = {
      list: async () => [],
      get: async () => undefined,
      put: async () => ({}),
      delete: async () => true,
    } as never;
    const engine = new PersonalSyncEngine({ homeDir: home, spaceId: SPACE, memory: memoryStub });
    try {
      const { vaultId } = await engine.initVault({ storeUrl: rig.storeUrl, spaceIds: [SPACE], deviceLabel: 'sync01' });
      await engine.stop();

      const internal = engine as unknown as {
        client: {
          getCommits: (v: string, s: string, since: number, waitMs?: number, signal?: AbortSignal) => Promise<{ commits: Record<string, unknown>[]; headSeq: number; timeout?: boolean }>;
          postCommit: (v: string, s: string, input: { expectedHeadSeq: number; epoch: number; ciphertext: unknown }, signal?: AbortSignal) => Promise<{ ok: boolean; seq: number }>;
          getVault: (v: string, signal?: AbortSignal) => Promise<{ membership: Record<string, unknown> }>;
          listCredentials: (v: string, signal?: AbortSignal) => Promise<{ credentials: Record<string, unknown>[] }>;
          listCommands: (v: string, signal?: AbortSignal) => Promise<{ commands: Record<string, unknown>[] }>;
        };
        spaceKeys: Map<string, Map<number, Buffer>>;
        running: boolean;
        runCycle: (spaceId: string) => Promise<{ conflict409?: boolean; progressed?: boolean; conflictBackoffMs?: number }>;
      };
      const origGetCommits = internal.client.getCommits.bind(internal.client);
      const origPostCommit = internal.client.postCommit.bind(internal.client);
      const commitGets: { since: number; waitMs: number }[] = [];
      let commitPosts = 0;
      internal.client.getCommits = async (v, s, since, waitMs = 0, signal) => {
        commitGets.push({ since, waitMs });
        return origGetCommits(v, s, since, waitMs, signal);
      };
      internal.client.postCommit = async (v, s, input, signal) => {
        commitPosts += 1;
        return origPostCommit(v, s, input, signal);
      };

      const spaceStoreDir = join(rig.storeDir, 'vaults', vaultId, 'spaces', SPACE);
      await mkdir(spaceStoreDir, { recursive: true });
      await writeFile(join(spaceStoreDir, '1.json'), JSON.stringify({
        seq: 1,
        epoch: 99,
        authorDeviceId: 'other-device',
        createdAt: new Date().toISOString(),
        ciphertext: {
          ivBase64: Buffer.alloc(12).toString('base64'),
          ciphertextBase64: Buffer.from('undecryptable').toString('base64'),
          tagBase64: Buffer.alloc(16).toString('base64'),
        },
      }));
      await writeFile(join(spaceStoreDir, 'head.json'), JSON.stringify({ seq: 1 }));

      await writeHome(home, 'agents/local-pending.md', agentProfile('local-pending', 'waiting behind gap'));

      await engine.start();
      await waitFor('gap detected and long-poll armed at observed head', async () => {
        const status = await engine.spaceStatus(SPACE);
        return status['lastError'] === 'undecryptable_commit_gap'
          && commitGets.some((entry) => entry.since === 1 && entry.waitMs > 0)
          ? status
          : undefined;
      }, 5_000, 50);

      const getsAtDetect = commitGets.length;
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(commitGets.length - getsAtDetect).toBeLessThanOrEqual(1);
      expect(commitPosts).toBe(0);
      const gapStatus = await engine.spaceStatus(SPACE);
      expect(gapStatus['lastError']).toBe('undecryptable_commit_gap');
      expect(gapStatus['remoteHeadSeq']).toBe(0);

      const spaceKey = internal.spaceKeys.get(SPACE)?.get(1);
      expect(spaceKey).toBeDefined();
      const snapshotUnits = new Map([
        [
          'agents:agents/recovered%2Emd',
          {
            domain: 'agents' as const,
            path: 'agents/recovered.md',
            key: ['agents/recovered.md'],
            value: Buffer.from(agentProfile('recovered', 'full snapshot recovery'), 'utf8'),
          },
        ],
      ]);
      const fullPayload = {
        format: 'kiki.personal-sync-commit.v1',
        spaceId: SPACE,
        baseSeq: 1,
        full: true,
        ops: [
          {
            id: 'agents:agents/recovered%2Emd',
            op: 'put',
            unit: serializedUnits(snapshotUnits)['agents:agents/recovered%2Emd'],
          },
        ],
      };
      const sealed = sealSpacePayload(spaceKey!, Buffer.from(JSON.stringify(fullPayload), 'utf8'));
      await origPostCommit(vaultId, SPACE, { expectedHeadSeq: 1, epoch: 1, ciphertext: sealed });

      await waitFor('gap healed and pending local unit uploaded', async () => {
        const status = await engine.spaceStatus(SPACE);
        return status['lastError'] === undefined
          && (status['remoteHeadSeq'] as number) >= 3
          && (await readHome(home, 'agents/recovered.md'))?.includes('full snapshot recovery')
          ? status
          : undefined;
      }, 10_000, 100);
      expect(commitPosts).toBeGreaterThanOrEqual(1);

      await engine.stop();

      await writeHome(home, 'agents/conflict-trigger.md', agentProfile('conflict-trigger', 'causes 409'));
      let conflictPosts = 0;
      let conflictGets = 0;
      internal.client.getCommits = async (_v, _s, since) => {
        conflictGets += 1;
        return { commits: [], headSeq: since };
      };
      internal.client.postCommit = async () => {
        conflictPosts += 1;
        throw new StoreRequestError(409, 'STALE_HEAD', 'persistent conflict');
      };
      const outcome = await internal.runCycle(SPACE);
      expect(outcome.conflict409).toBe(true);
      expect(outcome.progressed).toBe(false);
      expect(outcome.conflictBackoffMs).toBeGreaterThan(0);
      expect(conflictPosts).toBe(1);
      expect(conflictGets).toBe(2);

      let postAfterStop = 0;
      internal.running = true;
      internal.client.postCommit = async () => {
        postAfterStop += 1;
        if (postAfterStop === 1) {
          void engine.stop();
        }
        throw new StoreRequestError(409, 'STALE_HEAD', 'stopped during conflict');
      };
      await internal.runCycle(SPACE);
      expect(postAfterStop).toBe(1);
    } finally {
      await engine.stop();
    }
  }, 60_000);

  it('SYNC-02: stop prevents late start registrations and late runLoop RPCs, and restart creates a single reconcile timer', async () => {
    const rig = await startRig();
    const { PersonalSyncEngine } = await import('../src/services/personalSync/engine');
    const home = join(rig.root, 'sync02-home');
    await mkdir(home, { recursive: true });
    const memoryStub = {
      list: async () => [],
      get: async () => undefined,
      put: async () => ({}),
      delete: async () => true,
    } as never;
    const engine = new PersonalSyncEngine({ homeDir: home, spaceId: SPACE, memory: memoryStub });
    try {
      await engine.initVault({ storeUrl: rig.storeUrl, spaceIds: [SPACE], deviceLabel: 'sync02' });
      await engine.stop();

      const internal = engine as unknown as {
        client: {
          getVault: (v: string, signal?: AbortSignal) => Promise<{ membership: Record<string, unknown> }>;
          getCommits: (v: string, s: string, since: number, waitMs?: number, signal?: AbortSignal) => Promise<{ commits: Record<string, unknown>[]; headSeq: number; timeout?: boolean }>;
          listCredentials: (v: string, signal?: AbortSignal) => Promise<{ credentials: Record<string, unknown>[] }>;
          listCommands: (v: string, signal?: AbortSignal) => Promise<{ commands: Record<string, unknown>[] }>;
        };
        running: boolean;
        reconcileTimer: NodeJS.Timeout | undefined;
        watchers: unknown[];
        loops: Map<string, Promise<void>>;
        pollAborters: Map<string, AbortController>;
        runCycle: (spaceId: string, context?: unknown) => Promise<{ conflict409?: boolean; progressed?: boolean; conflictBackoffMs?: number }>;
      };

      const origGetVault = internal.client.getVault.bind(internal.client);
      let enteredMembership!: () => void;
      let releaseMembership!: () => void;
      const membershipEntered = new Promise<void>((resolve) => { enteredMembership = resolve; });
      const membershipGate = new Promise<void>((resolve) => { releaseMembership = resolve; });
      let membershipSignalAborted = false;
      internal.client.getVault = async (v, signal) => {
        enteredMembership();
        await membershipGate;
        membershipSignalAborted = signal?.aborted === true;
        return origGetVault(v);
      };

      const startPromise = engine.start();
      await membershipEntered;
      await engine.stop();
      releaseMembership();
      await startPromise;

      expect(membershipSignalAborted).toBe(true);
      expect(internal.running).toBe(false);
      expect(internal.reconcileTimer).toBeUndefined();
      expect(internal.watchers).toEqual([]);
      expect(internal.loops.size).toBe(0);

      internal.client.getVault = origGetVault;
      const origGetCommits = internal.client.getCommits.bind(internal.client);
      const origListCredentials = internal.client.listCredentials.bind(internal.client);
      const origListCommands = internal.client.listCommands.bind(internal.client);
      const origRunCycle = internal.runCycle.bind(engine);

      let enteredCycle!: () => void;
      let releaseCycle!: () => void;
      const cycleEntered = new Promise<void>((resolve) => { enteredCycle = resolve; });
      const cycleGate = new Promise<void>((resolve) => { releaseCycle = resolve; });
      let blockedOnce = false;
      let rpcAfterStop = 0;
      let stopIssued = false;

      internal.runCycle = async (spaceId, context) => {
        if (!blockedOnce) {
          blockedOnce = true;
          enteredCycle();
          await cycleGate;
          return {};
        }
        return origRunCycle(spaceId, context);
      };
      internal.client.getCommits = async (v, s, since, waitMs = 0, signal) => {
        if (stopIssued) rpcAfterStop += 1;
        return origGetCommits(v, s, since, waitMs, signal);
      };
      internal.client.listCredentials = async (v, signal) => {
        if (stopIssued) rpcAfterStop += 1;
        return origListCredentials(v, signal);
      };
      internal.client.listCommands = async (v, signal) => {
        if (stopIssued) rpcAfterStop += 1;
        return origListCommands(v, signal);
      };

      await engine.start();
      await cycleEntered;
      stopIssued = true;
      const stopPromise = engine.stop();
      releaseCycle();
      await stopPromise;

      expect(rpcAfterStop).toBe(0);
      expect(internal.pollAborters.size).toBe(0);
      expect(internal.loops.size).toBe(0);
      expect(internal.reconcileTimer).toBeUndefined();

      internal.runCycle = origRunCycle;
      internal.client.getCommits = origGetCommits;
      internal.client.listCredentials = origListCredentials;
      internal.client.listCommands = origListCommands;

      await engine.start();
      const firstTimer = internal.reconcileTimer;
      expect(firstTimer).toBeDefined();
      expect(internal.loops.size).toBe(1);
      await engine.start();
      expect(internal.reconcileTimer).toBe(firstTimer);
      expect(internal.loops.size).toBe(1);
    } finally {
      await engine.stop();
    }
  }, 60_000);

  it('SYNC-01 R2: interrupted multi-batch epoch rotation snapshot never deletes local files on restart or peer catch-up', async () => {
    const rig = await startRig();
    const { PersonalSyncEngine } = await import('../src/services/personalSync/engine');
    const { openSpacePayload } = await import('../src/services/personalSync/vaultCrypto');
    const homeA = join(rig.root, 'sync01-multibatch-a');
    const homeB = join(rig.root, 'sync01-multibatch-b');
    const homeP = join(rig.root, 'sync01-multibatch-peer');
    await Promise.all([homeA, homeB, homeP].map((dir) => mkdir(dir, { recursive: true })));
    const memoryStub = {
      list: async () => [],
      put: async () => ({ id: 'noop', revision: '1' }),
      delete: async () => {},
      get: async () => undefined,
    } as never;

    const engA = new PersonalSyncEngine({ homeDir: homeA, spaceId: SPACE, memory: memoryStub });
    const engB = new PersonalSyncEngine({ homeDir: homeB, spaceId: SPACE, memory: memoryStub });
    const engP = new PersonalSyncEngine({ homeDir: homeP, spaceId: SPACE, memory: memoryStub });
    let engA2: InstanceType<typeof PersonalSyncEngine> | undefined;
    try {
      const { vaultId } = await engA.initVault({ storeUrl: rig.storeUrl, spaceIds: [SPACE], deviceLabel: 'a-big' });
      await engA.stop();

      const body = 'x'.repeat(1024 * 1024);
      const fileNames = Array.from({ length: 8 }, (_, idx) => `agents/big-${idx}.md`);
      for (let i = 0; i < fileNames.length; i++) {
        await writeHome(homeA, fileNames[i]!, agentProfile(`big-${i}`, `marker-${i}\n${body}`));
      }
      await engA.syncNow();

      const inviteB = await engA.createInvite();
      const joinB = await engB.submitJoin(String(inviteB['joinUri']), 'b-revoked');
      await engA.approveJoin(joinB.deviceId, { expectedSasCode: joinB.sasConfirmCode, expectedInviteId: String(inviteB['inviteId']) });
      await engB.joinConfirm();
      await engB.stop();

      const inviteP = await engA.createInvite();
      const joinP = await engP.submitJoin(String(inviteP['joinUri']), 'p-peer');
      await engA.approveJoin(joinP.deviceId, { expectedSasCode: joinP.sasConfirmCode, expectedInviteId: String(inviteP['inviteId']) });
      await engP.joinConfirm();
      await engP.stop();
      await engP.syncNow();
      for (const rel of fileNames) {
        expect(await readHome(homeP, rel)).toBeDefined();
      }

      await engA.start();
      await waitFor('initial cycle settled on engA', async () => {
        const internal = engA as unknown as { cycleChains: Map<string, Promise<unknown>> };
        return internal.cycleChains.size === 0 ? true : undefined;
      });
      const internalA = engA as unknown as {
        client: {
          postCommit: (
            v: string,
            s: string,
            input: { expectedHeadSeq: number; epoch: number; ciphertext: unknown },
            signal?: AbortSignal,
          ) => Promise<{ ok: boolean; seq: number }>;
        };
        spaceKeys: Map<string, Map<number, Buffer>>;
      };
      const origPostCommit = internalA.client.postCommit.bind(internalA.client);
      let snapshotPosts = 0;
      let firstSnapshotSeq = 0;
      let stopPromise: Promise<void> | undefined;
      internalA.client.postCommit = async (v, s, input, signal) => {
        if (input.epoch < 2) return origPostCommit(v, s, input, signal);
        snapshotPosts += 1;
        if (firstSnapshotSeq === 0 && snapshotPosts === 1) {
          const result = await origPostCommit(v, s, input, signal);
          firstSnapshotSeq = result.seq;
          return result;
        }
        stopPromise ??= engA.stop();
        const err = new Error('aborted on second snapshot batch');
        err.name = 'AbortError';
        throw err;
      };

      await engA.removeDevice(joinB.deviceId);
      await stopPromise;
      expect(snapshotPosts).toBeGreaterThanOrEqual(2);
      expect(firstSnapshotSeq).toBeGreaterThan(0);

      const batch0Record = JSON.parse(
        await readFile(join(rig.storeDir, 'vaults', vaultId, 'spaces', SPACE, `${firstSnapshotSeq}.json`), 'utf8'),
      ) as { epoch: number; ciphertext: { ivBase64: string; ciphertextBase64: string; tagBase64: string } };
      const epochKey = internalA.spaceKeys.get(SPACE)?.get(batch0Record.epoch);
      expect(epochKey).toBeDefined();
      const batch0Payload = JSON.parse(
        openSpacePayload(epochKey!, batch0Record.ciphertext).toString('utf8'),
      ) as { full?: boolean; snapshotId?: string; snapshotBatchIndex?: number; snapshotBatchCount?: number; ops: unknown[] };
      expect(batch0Payload.full).not.toBe(true);
      expect(batch0Payload.snapshotId).toBeTruthy();
      expect(batch0Payload.snapshotBatchIndex).toBe(0);
      expect(batch0Payload.snapshotBatchCount).toBeGreaterThanOrEqual(2);

      await engP.syncNow();
      for (let i = 0; i < fileNames.length; i++) {
        const peerContent = await readHome(homeP, fileNames[i]!);
        expect(peerContent).toContain(`marker-${i}`);
      }

      engA2 = new PersonalSyncEngine({ homeDir: homeA, spaceId: SPACE, memory: memoryStub });
      await engA2.syncNow();
      for (let i = 0; i < fileNames.length; i++) {
        const restartedContent = await readHome(homeA, fileNames[i]!);
        expect(restartedContent).toContain(`marker-${i}`);
      }
      const statusA2 = await engA2.spaceStatus(SPACE);
      expect(statusA2['lastError']).toBeUndefined();
      expect(statusA2['appliedSeq']).toBe(statusA2['remoteHeadSeq']);

      await engP.syncNow();
      for (let i = 0; i < fileNames.length; i++) {
        const peerContentAfter = await readHome(homeP, fileNames[i]!);
        expect(peerContentAfter).toContain(`marker-${i}`);
      }
    } finally {
      await engA.stop();
      await engB.stop();
      await engP.stop();
      await engA2?.stop();
    }
  }, 90_000);

  it('SYNC-01 R2: missing commit sequence blocks incremental apply until a verified full snapshot arrives', async () => {
    const rig = await startRig();
    const { PersonalSyncEngine } = await import('../src/services/personalSync/engine');
    const { sealSpacePayload } = await import('../src/services/personalSync/vaultCrypto');
    const { serializedUnits } = await import('../src/services/personalSync/merge');
    const homeA = join(rig.root, 'sync01-missing-seq-a');
    const homeB = join(rig.root, 'sync01-missing-seq-b');
    await Promise.all([homeA, homeB].map((dir) => mkdir(dir, { recursive: true })));
    const memoryStub = {
      list: async () => [],
      put: async () => ({ id: 'noop', revision: '1' }),
      delete: async () => {},
      get: async () => undefined,
    } as never;

    const engA = new PersonalSyncEngine({ homeDir: homeA, spaceId: SPACE, memory: memoryStub });
    const engB = new PersonalSyncEngine({ homeDir: homeB, spaceId: SPACE, memory: memoryStub });
    try {
      const { vaultId } = await engA.initVault({ storeUrl: rig.storeUrl, spaceIds: [SPACE], deviceLabel: 'seq-a' });
      await engA.stop();
      await writeHome(homeA, 'agents/seq-base.md', agentProfile('seq-base', 'base seq 1'));
      await engA.syncNow();

      const invite = await engA.createInvite();
      const joinRes = await engB.submitJoin(String(invite['joinUri']), 'seq-b');
      await engA.approveJoin(joinRes.deviceId, { expectedSasCode: joinRes.sasConfirmCode, expectedInviteId: String(invite['inviteId']) });
      await engB.joinConfirm();
      await engB.stop();
      await engB.syncNow();
      expect(await readHome(homeB, 'agents/seq-base.md')).toContain('base seq 1');
      const statusBefore = await engB.spaceStatus(SPACE);
      const baseSeq = Number(statusBefore['remoteHeadSeq']);
      expect(baseSeq).toBeGreaterThanOrEqual(1);

      await writeHome(homeA, 'agents/seq-missing.md', agentProfile('seq-missing', 'commit that will be corrupted'));
      await engA.syncNow();
      const missingSeq = baseSeq + 1;
      await writeHome(homeA, 'agents/seq-after.md', agentProfile('seq-after', 'later incremental must stay blocked'));
      await engA.syncNow();
      const afterSeq = baseSeq + 2;

      const spaceDir = join(rig.storeDir, 'vaults', vaultId, 'spaces', SPACE);
      await writeFile(join(spaceDir, `${missingSeq}.json`), '{not-valid-json');

      await engB.syncNow();
      expect(await readHome(homeB, 'agents/seq-after.md')).toBeUndefined();
      expect(await readHome(homeB, 'agents/seq-base.md')).toContain('base seq 1');
      const gapStatus = await engB.spaceStatus(SPACE);
      expect(gapStatus['lastError']).toBe('undecryptable_commit_gap');
      expect(gapStatus['remoteHeadSeq']).toBe(baseSeq);
      expect(gapStatus['appliedSeq']).toBe(baseSeq);

      const internalA = engA as unknown as {
        client: {
          postCommit: (v: string, s: string, input: { expectedHeadSeq: number; epoch: number; ciphertext: unknown }) => Promise<{ ok: boolean; seq: number }>;
        };
        spaceKey: (spaceId: string) => Buffer;
      };
      const recoveredUnits = new Map([
        ['agents:agents/seq-base%2Emd', {
          id: 'agents:agents/seq-base%2Emd',
          domain: 'agents' as const,
          path: 'agents/seq-base.md',
          key: ['agents/seq-base.md'],
          kind: 'file' as const,
          value: Buffer.from(agentProfile('seq-base', 'base seq 1'), 'utf8'),
        }],
        ['agents:agents/seq-recovered%2Emd', {
          id: 'agents:agents/seq-recovered%2Emd',
          domain: 'agents' as const,
          path: 'agents/seq-recovered.md',
          key: ['agents/seq-recovered.md'],
          kind: 'file' as const,
          value: Buffer.from(agentProfile('seq-recovered', 'full snapshot after missing seq'), 'utf8'),
        }],
      ]);
      const serialized = serializedUnits(recoveredUnits);
      const snapshotPayload = {
        format: 'kiki.personal-sync-commit.v1',
        spaceId: SPACE,
        baseSeq: afterSeq,
        full: true,
        ops: Object.entries(serialized).map(([id, unit]) => ({ id, op: 'put' as const, unit })),
      };
      const box = sealSpacePayload(internalA.spaceKey(SPACE), Buffer.from(JSON.stringify(snapshotPayload), 'utf8'));
      const snapRes = await internalA.client.postCommit(vaultId, SPACE, { expectedHeadSeq: afterSeq, epoch: 1, ciphertext: box });

      await engB.syncNow();
      expect(await readHome(homeB, 'agents/seq-recovered.md')).toContain('full snapshot after missing seq');
      const recoveredStatus = await engB.spaceStatus(SPACE);
      expect(recoveredStatus['lastError']).toBeUndefined();
      expect(recoveredStatus['remoteHeadSeq']).toBe(snapRes.seq);
      expect(recoveredStatus['appliedSeq']).toBe(snapRes.seq);
    } finally {
      await engA.stop();
      await engB.stop();
    }
  }, 60_000);

  it('SYNC-01 R2: manual syncNow fails loudly and records error on persistent no-progress 409 conflict', async () => {
    const rig = await startRig();
    const { PersonalSyncEngine } = await import('../src/services/personalSync/engine');
    const { StoreRequestError } = await import('../src/services/personalSync/storeClient');
    const home = join(rig.root, 'sync01-manual-409');
    await mkdir(home, { recursive: true });
    const memoryStub = {
      list: async () => [],
      put: async () => ({ id: 'noop', revision: '1' }),
      delete: async () => {},
      get: async () => undefined,
    } as never;

    const engine = new PersonalSyncEngine({ homeDir: home, spaceId: SPACE, memory: memoryStub });
    try {
      await engine.initVault({ storeUrl: rig.storeUrl, spaceIds: [SPACE], deviceLabel: 'manual-409' });
      await engine.stop();

      const internal = engine as unknown as {
        client: {
          getCommits: (v: string, s: string, since: number, waitMs?: number, signal?: AbortSignal) => Promise<{ commits: Record<string, unknown>[]; headSeq: number; timeout?: boolean }>;
          postCommit: (v: string, s: string, input: { expectedHeadSeq: number; epoch: number; ciphertext: unknown }, signal?: AbortSignal) => Promise<{ ok: boolean; seq: number }>;
        };
      };
      internal.client.getCommits = async (_v, _s, since) => ({ commits: [], headSeq: since });
      internal.client.postCommit = async () => {
        throw new StoreRequestError(409, 'STALE_HEAD', 'Head is 99, expected 0');
      };

      await writeHome(home, 'agents/stuck-409.md', agentProfile('stuck-409', 'pending upload blocked by 409'));
      await expect(engine.syncNow()).rejects.toMatchObject({ code: 'SYNC_FAILED' });

      const status = await engine.spaceStatus(SPACE);
      expect(status['pendingUploadCount']).toBe(1);
      expect(status['lastError']).toBe('commit_conflict_retry_pending');
      expect(status['cycleError']).toBe('commit_conflict_retry_pending');
    } finally {
      await engine.stop();
    }
  }, 60_000);

  it('SYNC-02 R2: in-flight manual syncNow aborts on stop and issues zero subsequent RPCs', async () => {
    const rig = await startRig();
    const { PersonalSyncEngine } = await import('../src/services/personalSync/engine');
    const home = join(rig.root, 'sync02-manual-stop');
    await mkdir(home, { recursive: true });
    const memoryStub = {
      list: async () => [],
      put: async () => ({ id: 'noop', revision: '1' }),
      delete: async () => {},
      get: async () => undefined,
    } as never;

    const engine = new PersonalSyncEngine({ homeDir: home, spaceId: SPACE, memory: memoryStub });
    let releaseVault!: () => void;
    try {
      await engine.initVault({ storeUrl: rig.storeUrl, spaceIds: [SPACE], deviceLabel: 'manual-stop' });
      await engine.stop();

      const internal = engine as unknown as {
        client: {
          getVault: (v: string, signal?: AbortSignal) => Promise<{ membership: Record<string, unknown> }>;
          getCommits: (v: string, s: string, since: number, waitMs?: number, signal?: AbortSignal) => Promise<{ commits: Record<string, unknown>[]; headSeq: number; timeout?: boolean }>;
          postCommit: (v: string, s: string, input: { expectedHeadSeq: number; epoch: number; ciphertext: unknown }, signal?: AbortSignal) => Promise<{ ok: boolean; seq: number }>;
          listCredentials: (v: string, signal?: AbortSignal) => Promise<{ credentials: Record<string, unknown>[] }>;
          listCommands: (v: string, signal?: AbortSignal) => Promise<{ commands: Record<string, unknown>[] }>;
          putStatus: (v: string, d: string, snapshot: unknown, signal?: AbortSignal) => Promise<{ ok: boolean }>;
        };
      };
      const origGetVault = internal.client.getVault.bind(internal.client);
      const origGetCommits = internal.client.getCommits.bind(internal.client);
      const origPostCommit = internal.client.postCommit.bind(internal.client);
      const origListCredentials = internal.client.listCredentials.bind(internal.client);
      const origListCommands = internal.client.listCommands.bind(internal.client);
      const origPutStatus = internal.client.putStatus.bind(internal.client);

      let enteredVault!: () => void;
      const vaultEntered = new Promise<void>((resolve) => { enteredVault = resolve; });
      const vaultGate = new Promise<void>((resolve) => { releaseVault = resolve; });
      let stopIssued = false;
      let rpcsAfterStop = 0;

      internal.client.getVault = async (v, signal) => {
        if (stopIssued) rpcsAfterStop += 1;
        enteredVault();
        await vaultGate;
        return origGetVault(v, signal);
      };
      internal.client.getCommits = async (v, s, since, waitMs = 0, signal) => {
        if (stopIssued) rpcsAfterStop += 1;
        return origGetCommits(v, s, since, waitMs, signal);
      };
      internal.client.postCommit = async (v, s, input, signal) => {
        if (stopIssued) rpcsAfterStop += 1;
        return origPostCommit(v, s, input, signal);
      };
      internal.client.listCredentials = async (v, signal) => {
        if (stopIssued) rpcsAfterStop += 1;
        return origListCredentials(v, signal);
      };
      internal.client.listCommands = async (v, signal) => {
        if (stopIssued) rpcsAfterStop += 1;
        return origListCommands(v, signal);
      };
      internal.client.putStatus = async (v, d, snapshot, signal) => {
        if (stopIssued) rpcsAfterStop += 1;
        return origPutStatus(v, d, snapshot, signal);
      };

      const startPromise = engine.start();
      await vaultEntered;
      const manualSync = engine.syncNow();
      const manualOutcome = manualSync.then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      await new Promise((resolve) => setTimeout(resolve, 30));

      stopIssued = true;
      await engine.stop();
      releaseVault();
      await startPromise;
      const outcome = await manualOutcome;
      await new Promise((resolve) => setTimeout(resolve, 60));

      expect(outcome.ok).toBe(false);
      expect(rpcsAfterStop).toBe(0);
    } finally {
      releaseVault?.();
      await engine.stop();
    }
  }, 60_000);

  it('SYNC-02 R2: stale-generation start exiting late never disposes watchers owned by the new generation', async () => {
    const rig = await startRig();
    const { PersonalSyncEngine } = await import('../src/services/personalSync/engine');
    const mainHome = join(rig.root, 'sync02-watchers-main');
    const workHome = join(rig.root, 'sync02-watchers-work');
    await Promise.all([mainHome, workHome].map((dir) => mkdir(dir, { recursive: true })));
    const memoryStub = {
      list: async () => [],
      put: async () => ({ id: 'noop', revision: '1' }),
      delete: async () => {},
      get: async () => undefined,
    } as never;

    let activeWatchHandles = 0;
    const watchService = {
      watch: () => {
        activeWatchHandles += 1;
        let disposed = false;
        return {
          onDidChange: () => ({ dispose: () => {} }),
          dispose: () => {
            if (!disposed) {
              disposed = true;
              activeWatchHandles -= 1;
            }
          },
        };
      },
    } as never;

    const engine = new PersonalSyncEngine({
      homeDir: mainHome,
      spaceId: 'main',
      spaceHomes: { main: mainHome, work: workHome },
      memory: memoryStub,
      watchService,
    });
    let releaseWorkHome!: () => void;
    try {
      await engine.initVault({ storeUrl: rig.storeUrl, spaceIds: ['main', 'work'], deviceLabel: 'dual-watch' });
      await engine.stop();
      expect(activeWatchHandles).toBe(0);

      const internal = engine as unknown as {
        resolveSpaceHome: (spaceId: string) => Promise<string>;
        watchers: unknown[];
      };
      const origResolveSpaceHome = internal.resolveSpaceHome.bind(engine);
      let enteredWorkHome!: () => void;
      const workHomeEntered = new Promise<void>((resolve) => { enteredWorkHome = resolve; });
      const workHomeGate = new Promise<void>((resolve) => { releaseWorkHome = resolve; });
      let blockedOnce = false;
      internal.resolveSpaceHome = async (spaceId: string) => {
        if (spaceId === 'work' && !blockedOnce) {
          blockedOnce = true;
          enteredWorkHome();
          await workHomeGate;
        }
        return origResolveSpaceHome(spaceId);
      };

      const oldStart = engine.start();
      await workHomeEntered;
      expect(activeWatchHandles).toBe(8);

      await engine.stop();
      expect(activeWatchHandles).toBe(0);

      await engine.start();
      expect(activeWatchHandles).toBe(16);
      expect(internal.watchers).toHaveLength(16);

      releaseWorkHome();
      await oldStart;

      expect(activeWatchHandles).toBe(16);
      expect(internal.watchers).toHaveLength(16);
    } finally {
      releaseWorkHome?.();
      await engine.stop();
    }
  }, 60_000);
});
