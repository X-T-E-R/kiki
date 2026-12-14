import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { SpaceUnit, Units } from '../portableSpace/treeProjection';
import { sameUnit, unitHash } from '../portableSpace/mergeEngine';
import { writeFileAtomic } from '../portableSpace/spaceFiles';

const execFileAsync = promisify(execFile);

function textMergeable(unit: SpaceUnit | undefined): unit is SpaceUnit & { value: Buffer } {
  return Buffer.isBuffer(unit?.value) && /\.(?:md|toml|json|txt|ya?ml)$/i.test(unit.path) && !unit.value.includes(0);
}

/** 3-way text merge through `git merge-file`; undefined when inputs are not mergeable text or regions conflict. */
export async function mergeUnitText(local: SpaceUnit, base: SpaceUnit, remote: SpaceUnit): Promise<SpaceUnit | undefined> {
  if (!textMergeable(local) || !textMergeable(base) || !textMergeable(remote) || local.domain === 'memories') return undefined;
  const dir = await mkdtemp(join(tmpdir(), 'kiki-psync-merge-'));
  try {
    await Promise.all([
      writeFileAtomic(join(dir, 'local'), local.value),
      writeFileAtomic(join(dir, 'base'), base.value),
      writeFileAtomic(join(dir, 'remote'), remote.value),
    ]);
    try {
      await execFileAsync('git', ['merge-file', 'local', 'base', 'remote'], { cwd: dir, timeout: 10_000 });
      return { ...local, value: await readFile(join(dir, 'local')) };
    } catch (error) {
      if (typeof (error as { code?: unknown }).code === 'number' || (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export type UnitOutcome =
  | { kind: 'unchanged' }
  | { kind: 'upload'; unit: SpaceUnit | undefined }
  | { kind: 'apply'; unit: SpaceUnit | undefined }
  | { kind: 'merged'; unit: SpaceUnit }
  | { kind: 'conflict'; conflictKind: 'modify_modify' | 'delete_modify' | 'initial_divergence'; remote: SpaceUnit | undefined };

function normalizeMemoryContent(unit: SpaceUnit | undefined): string | undefined {
  if (!unit || unit.domain !== 'memories' || !Buffer.isBuffer(unit.value)) return undefined;
  const text = unit.value.toString('utf8');
  const divider = text.indexOf('\n---\n');
  if (!text.startsWith('---\n') || divider < 0) return text;
  try {
    const metadata = JSON.parse(text.slice(4, divider)) as Record<string, unknown>;
    delete metadata['revision'];
    if (metadata['origin'] !== null && typeof metadata['origin'] === 'object') delete (metadata['origin'] as Record<string, unknown>)['revision'];
    delete metadata['source'];
    return JSON.stringify(metadata) + '\n' + text.slice(divider + 5);
  } catch {
    return text;
  }
}

export function sameSyncUnit(left: SpaceUnit | undefined, right: SpaceUnit | undefined): boolean {
  if (left?.domain === 'memories' || right?.domain === 'memories') {
    if (left === undefined || right === undefined) return left === right;
    if (left.domain !== 'memories' || right.domain !== 'memories') return false;
    const leftNorm = normalizeMemoryContent(left);
    const rightNorm = normalizeMemoryContent(right);
    if (leftNorm === undefined || rightNorm === undefined) return sameUnit(left, right);
    return leftNorm === rightNorm;
  }
  return sameUnit(left, right);
}

/** Per-unit 3-way decision against the common base snapshot; memory revision counters are compared semantically so import revision bumps do not masquerade as edits. */
export function decideUnit(id: string, local: SpaceUnit | undefined, base: SpaceUnit | undefined, remote: SpaceUnit | undefined): UnitOutcome {
  const localSameBase = sameSyncUnit(local, base);
  const remoteSameBase = sameSyncUnit(remote, base);
  if (localSameBase && remoteSameBase) return { kind: 'unchanged' };
  if (sameSyncUnit(local, remote)) return { kind: 'unchanged' };
  if (base === undefined) {
    if (local === undefined) return { kind: 'apply', unit: remote };
    if (remote === undefined) return { kind: 'upload', unit: local };
    return { kind: 'conflict', conflictKind: 'initial_divergence', remote };
  }
  if (remoteSameBase) {
    return { kind: 'upload', unit: local };
  }
  if (localSameBase) {
    return { kind: 'apply', unit: remote };
  }
  if (local !== undefined && remote !== undefined && base !== undefined) {
    return { kind: 'conflict', conflictKind: 'modify_modify', remote };
  }
  return { kind: 'conflict', conflictKind: 'delete_modify', remote };
}

export function serializedUnits(units: Units): Record<string, { domain: string; path: string; key: string[]; encoding: 'json' | 'base64' | 'none'; data?: string }> {
  const out: Record<string, { domain: string; path: string; key: string[]; encoding: 'json' | 'base64' | 'none'; data?: string }> = {};
  for (const [id, unit] of [...units].toSorted(([a], [b]) => (a < b ? -1 : 1))) {
    if (unit.value === undefined) {
      out[id] = { domain: unit.domain, path: unit.path, key: unit.key, encoding: 'none' };
    } else if (Buffer.isBuffer(unit.value)) {
      out[id] = { domain: unit.domain, path: unit.path, key: unit.key, encoding: 'base64', data: unit.value.toString('base64') };
    } else {
      out[id] = { domain: unit.domain, path: unit.path, key: unit.key, encoding: 'json', data: JSON.stringify(unit.value) };
    }
  }
  return out;
}

export function deserializedUnits(raw: Record<string, { domain: string; path: string; key: string[]; encoding: string; data?: string }>): Units {
  const units: Units = new Map();
  for (const [id, entry] of Object.entries(raw ?? {})) {
    if (!entry || typeof entry !== 'object') continue;
    const domain = entry.domain as SpaceUnit['domain'];
    if (entry.encoding === 'base64' && typeof entry.data === 'string') {
      units.set(id, { domain, path: String(entry.path), key: Array.isArray(entry.key) ? entry.key.map(String) : [String(entry.path)], value: Buffer.from(entry.data, 'base64') });
    } else if (entry.encoding === 'json' && typeof entry.data === 'string') {
      try {
        units.set(id, { domain, path: String(entry.path), key: Array.isArray(entry.key) ? entry.key.map(String) : [String(entry.path)], value: JSON.parse(entry.data) });
      } catch {
      }
    }
  }
  return units;
}

export function unitSummary(unit: SpaceUnit | undefined): string | undefined {
  if (!unit) return undefined;
  if (unit.domain === 'credentials') return 'Credential (masked)';
  return Buffer.isBuffer(unit.value) ? `${unit.value.length} bytes` : JSON.stringify(unit.value).slice(0, 256);
}

export { unitHash };
export function newOpId(): string {
  return randomBytes(8).toString('hex');
}
